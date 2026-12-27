import { urgentStub } from "../durable/urgent";
import type { Receipt } from "@shared/types";
import { retry, sleep } from "./retry";

export interface ReceiptRow {
  id: string;
  message_id: string;
  retry_seconds: number;
  expire_at: number;
  callback_url: string | null;
  created_at: number;
  last_sent_at: number | null;
  sent_count: number;
  acknowledged_at: number | null;
  acknowledged_by: string | null;
  cancelled_at: number | null;
  expired_at: number | null;
  called_back_at: number | null;
}

export function toReceipt(r: ReceiptRow & { acknowledged_by_name?: string | null }): Receipt {
  const expired = r.expired_at !== null || (r.acknowledged_at === null && Date.now() >= r.expire_at);
  return {
    id: r.id,
    acknowledged: r.acknowledged_at !== null,
    acknowledgedAt: r.acknowledged_at,
    acknowledgedBy: r.acknowledged_by_name ?? null,
    lastSentAt: r.last_sent_at,
    sentCount: r.sent_count,
    repeating: r.retry_seconds > 0 && r.acknowledged_at === null && r.cancelled_at === null && !expired,
    expired,
    expireAt: r.expire_at,
    cancelled: r.cancelled_at !== null,
    calledBack: r.called_back_at !== null,
  };
}

export async function getReceipt(env: Env, id: string) {
  return env.DB.prepare(
    `SELECT r.*, m.app_id, m.sender_user_id
     FROM receipts r JOIN messages m ON m.id = r.message_id
     WHERE r.id = ?`,
  )
    .bind(id)
    .first<ReceiptRow & { app_id: string | null; sender_user_id: string | null }>();
}

/** How long a send waits for the repeats to be scheduled. */
const START_WAIT_MS = 4000;

/** Schedules an urgent alert's repeats. Gives false when that didn't work. */
export async function startRepeats(env: Env, id: string, retrySeconds: number, expireAt: number): Promise<boolean> {
  const started = retry(() => urgentStub(env, id).start(id, retrySeconds, expireAt)).then(
    () => true,
    (e) => {
      console.error("starting urgent repeats failed", e);
      return false;
    },
  );
  return Promise.race([started, sleep(START_WAIT_MS).then(() => false)]);
}

/**
 * Drops the timers of alerts that are closed in D1. The caller needn't wait for it: every alarm
 * checks D1 before it rings, so a timer that outlives this only wakes once more and goes away.
 */
export function stopRepeats(env: Env, ctx: ExecutionContext, ids: string[]) {
  for (const id of ids) {
    ctx.waitUntil(retry(() => urgentStub(env, id).stop()).catch((e) => console.error("stopping urgent repeats failed", e)));
  }
}

/** Acknowledges an urgent alert on behalf of one of its recipients. Returns false if not allowed or already closed. */
export async function acknowledgeReceipt(env: Env, ctx: ExecutionContext, id: string, userId: string) {
  const now = Date.now();
  const [acknowledged] = await env.DB.batch<{ id: string }>([
    env.DB.prepare(
      `UPDATE receipts SET acknowledged_at = ?, acknowledged_by = ?
       WHERE id = ? AND acknowledged_at IS NULL AND cancelled_at IS NULL AND expired_at IS NULL AND expire_at > ?
         AND EXISTS (SELECT 1 FROM deliveries d WHERE d.message_id = receipts.message_id AND d.user_id = ?)
       RETURNING id`,
    ).bind(now, userId, id, now, userId),
    env.DB.prepare(
      `UPDATE deliveries SET read_at = COALESCE(read_at, ?)
       WHERE user_id = ? AND message_id =
         (SELECT message_id FROM receipts WHERE id = ? AND acknowledged_at = ? AND acknowledged_by = ?)`,
    ).bind(now, userId, id, now, userId),
  ]);
  if (!acknowledged.results.length) return false;

  stopRepeats(env, ctx, [id]);
  ctx.waitUntil(runCallback(env, id).catch((e) => console.error("receipt callback failed", e)));
  return true;
}

export async function cancelReceipt(env: Env, ctx: ExecutionContext, id: string) {
  const res = await env.DB.prepare(
    "UPDATE receipts SET cancelled_at = ? WHERE id = ? AND acknowledged_at IS NULL AND cancelled_at IS NULL",
  )
    .bind(Date.now(), id)
    .run();
  stopRepeats(env, ctx, [id]);
  return Boolean(res.meta.changes);
}

async function runCallback(env: Env, id: string) {
  const r = await env.DB.prepare("SELECT callback_url, acknowledged_at, acknowledged_by, message_id FROM receipts WHERE id = ?")
    .bind(id)
    .first<{ callback_url: string | null; acknowledged_at: number; acknowledged_by: string | null; message_id: string }>();
  if (!r?.callback_url) return;
  const body = new URLSearchParams({
    receipt: id,
    request: r.message_id,
    acknowledged: "1",
    acknowledged_at: String(Math.floor(r.acknowledged_at / 1000)),
    // The callback URL can be any third-party service, so send the user's opaque Flare ID (like
    // Pushover's user key) rather than their email address.
    acknowledged_by: r.acknowledged_by ?? "",
  });
  const res = await fetch(r.callback_url, {
    method: "POST",
    body,
    headers: { "user-agent": "Flare-Callback/1" },
    signal: AbortSignal.timeout(10_000),
  });
  if (res.ok) {
    await env.DB.prepare("UPDATE receipts SET called_back_at = ? WHERE id = ?").bind(Date.now(), id).run();
  }
}
