import { DurableObject } from "cloudflare:workers";
import type { Priority } from "@shared/types";
import { buildPushContent, pushToTargets } from "../lib/push";
import type { ReceiptRow } from "../lib/receipts";
import { retry } from "../lib/retry";

/**
 * Typed stub for a receipt's alarm object. The config binds URGENT by Worker *name* (a Worker
 * can't reference its own definition), so cf infers an untyped namespace; narrow it here.
 */
export function urgentStub(env: Env, receiptId: string) {
  const ns = env.URGENT as unknown as DurableObjectNamespace<UrgentAlert>;
  return ns.get(ns.idFromName(receiptId));
}

interface State {
  receiptId: string;
  retrySeconds: number;
  expireAt: number;
  /** When the alarm is due next. Missing on alerts started before this was stored. */
  nextAt?: number;
}

/** An alarm this close to its time counts as on time. */
const EARLY_MS = 1000;
/** How often, and until how long after expiry, to try marking the receipt expired. */
const EXPIRE_RETRY_MS = 60_000;
const EXPIRE_GIVE_UP_MS = 3600_000;

/**
 * One instance per urgent (priority 2) message, keyed by receipt ID. It re-sends the
 * push every `retry` seconds until the alert is acknowledged, cancelled or expires.
 * D1 is the source of truth; this object only holds the timer.
 */
export class UrgentAlert extends DurableObject<Env> {
  async start(receiptId: string, retrySeconds: number, expireAt: number) {
    const nextAt = Math.min(Date.now() + retrySeconds * 1000, expireAt);
    await this.schedule({ receiptId, retrySeconds, expireAt }, nextAt);
  }

  async stop() {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  private async schedule(state: State, nextAt: number) {
    // Not awaited one by one, so both are written together or not at all.
    await Promise.all([this.ctx.storage.put<State>("state", { ...state, nextAt }), this.ctx.storage.setAlarm(nextAt)]);
  }

  /**
   * The next alarm is always set before anything that can fail or be slow, and nothing is
   * scheduled afterwards. So an error can cost one repeat but never the ones after it, repeats
   * don't drift by the time sending takes, and an alert that stop() closes meanwhile stays closed.
   */
  async alarm() {
    const state = await this.ctx.storage.get<State>("state");
    if (!state) return;
    const now = Date.now();

    if (now >= state.expireAt - EARLY_MS) return this.expire(state, now);

    // Cloudflare may run an alarm more than once. If this repeat was already taken care of, the
    // stored time is that of the next one: keep waiting for it rather than ring twice.
    const due = state.nextAt ?? now;
    if (now < due - EARLY_MS) return this.ctx.storage.setAlarm(due);

    // The next repeat stays on the original schedule. When this one is late, it's the first that
    // isn't right on its heels.
    const every = state.retrySeconds * 1000;
    const next = due + every * (Math.max(0, Math.round((now - due) / every)) + 1);
    await this.schedule(state, Math.min(next, state.expireAt));

    try {
      await this.repeat(state, now);
    } catch (e) {
      console.error("urgent repeat failed", e);
    }
  }

  private async expire(state: State, now: number) {
    if (now < state.expireAt + EXPIRE_GIVE_UP_MS) await this.ctx.storage.setAlarm(now + EXPIRE_RETRY_MS);
    try {
      await retry(() =>
        this.env.DB.prepare(
          `UPDATE receipts SET expired_at = ?
           WHERE id = ? AND expired_at IS NULL AND acknowledged_at IS NULL AND cancelled_at IS NULL`,
        )
          .bind(now, state.receiptId)
          .run(),
      );
    } catch (e) {
      console.error("marking an urgent alert expired failed", e);
      if (now < state.expireAt + EXPIRE_GIVE_UP_MS) return;
    }
    await this.stop();
  }

  private async repeat(state: State, now: number) {
    const env = this.env;
    const r = await retry(() =>
      env.DB.prepare(
        `SELECT r.*, m.title, m.body, m.html, m.priority, m.sound, m.sound_url, m.url, m.app_name
         FROM receipts r JOIN messages m ON m.id = r.message_id WHERE r.id = ?`,
      )
        .bind(state.receiptId)
        .first<
          ReceiptRow & {
            title: string | null;
            body: string;
            html: number;
            priority: Priority;
            sound: string | null;
            sound_url: string | null;
            url: string | null;
            app_name: string | null;
          }
        >(),
    );

    // retry_seconds = 0 marks an alert that was sent once without repeating (worker/lib/limits.ts).
    if (!r || r.acknowledged_at || r.cancelled_at || r.expired_at || r.retry_seconds <= 0) return this.stop();

    const { results: targets } = await retry(() =>
      env.DB.prepare("SELECT id AS deliveryId, user_id AS userId FROM deliveries WHERE message_id = ? AND notify = 1")
        .bind(r.message_id)
        .all<{ deliveryId: string; userId: string }>(),
    );
    // Closed since the receipt was read: don't ring any more.
    if (!(await this.ctx.storage.get("state"))) return;

    const attempt = r.sent_count + 1;
    const content = buildPushContent({
      id: r.message_id,
      title: r.title,
      body: r.body,
      html: Boolean(r.html),
      priority: r.priority,
      sound: r.sound,
      soundUrl: r.sound_url,
      url: r.url,
      appName: r.app_name,
      receipt: r.id,
      attempt,
      retrySeconds: r.retry_seconds,
      expireAt: r.expire_at,
    });
    await pushToTargets(env, targets, content, { ttl: Math.min(r.retry_seconds * 2, 3600), topic: r.id });
    await retry(() =>
      env.DB.prepare("UPDATE receipts SET last_sent_at = ?, sent_count = ? WHERE id = ?").bind(now, attempt, r.id).run(),
    );
  }
}
