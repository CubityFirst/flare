import {
  KEY_REQUESTS_PER_MINUTE,
  MAX_REPEATING_PER_APP,
  MAX_REPEATING_PER_RECIPIENT,
  MAX_REPEATING_PER_SENDER,
} from "@shared/limits";
import { fail } from "./context";

export * from "@shared/limits";

/*
 * Request rates use Cloudflare's rate-limiting bindings (see cloudflare.config.ts). Those count
 * per Cloudflare location and are approximate, which is fine for stopping abuse.
 */

type Limiter = { limit(options: { key: string }): Promise<{ success: boolean }> };

async function allowed(limiter: Limiter | undefined, key: string): Promise<boolean> {
  // Not configured (tests) or the limiter itself failing shouldn't block sending.
  if (!limiter) return true;
  try {
    return (await limiter.limit({ key })).success;
  } catch (e) {
    console.error("rate limiter failed", e);
    return true;
  }
}

/** Fails with 429 when an API key has made too many requests in the last minute. */
export async function limitApiKey(env: Env, keyId: string) {
  const limiter = (env as Env & { SEND_LIMIT?: Limiter }).SEND_LIMIT;
  if (!(await allowed(limiter, `key:${keyId}`))) {
    fail(429, `Too many requests: an API key can make ${KEY_REQUESTS_PER_MINUTE} per minute`);
  }
}

/** Whether this IP address may exchange another app sign-in code right now. */
export function allowTokenExchange(env: Env, ip: string): Promise<boolean> {
  return allowed((env as Env & { TOKEN_LIMIT?: Limiter }).TOKEN_LIMIT, `ip:${ip}`);
}

const ACTIVE = `r.retry_seconds > 0 AND r.acknowledged_at IS NULL AND r.cancelled_at IS NULL
  AND r.expired_at IS NULL AND r.expire_at > ?`;

/**
 * Whether a new urgent alert may repeat, or would pass one of the caps on repeating alerts.
 * Over a cap, the alert is still delivered and acknowledgeable once; it just doesn't repeat.
 * Each repeating alert keeps a Durable Object timer running, and repeats are what make an
 * alarm hard to ignore, so these caps bound both cost and abuse.
 */
export async function mayRepeat(
  env: Env,
  sender: { id: string },
  appId: string | null,
  recipientIds: string[],
  now = Date.now(),
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const counts = await env.DB.prepare(
    `SELECT
       (SELECT COUNT(*) FROM receipts r JOIN messages m ON m.id = r.message_id WHERE m.app_id = ? AND ${ACTIVE}) AS app_n,
       (SELECT COUNT(*) FROM receipts r JOIN messages m ON m.id = r.message_id WHERE m.sender_user_id = ? AND ${ACTIVE}) AS sender_n`,
  )
    .bind(appId, now, sender.id, now)
    .first<{ app_n: number; sender_n: number }>();
  if (appId && (counts?.app_n ?? 0) >= MAX_REPEATING_PER_APP) {
    return { ok: false, reason: `this app already has ${MAX_REPEATING_PER_APP} repeating urgent alerts` };
  }
  if ((counts?.sender_n ?? 0) >= MAX_REPEATING_PER_SENDER) {
    return { ok: false, reason: `you already have ${MAX_REPEATING_PER_SENDER} repeating urgent alerts` };
  }
  for (let i = 0; i < recipientIds.length; i += 90) {
    const chunk = recipientIds.slice(i, i + 90);
    const busy = await env.DB.prepare(
      `SELECT d.user_id FROM receipts r JOIN messages m ON m.id = r.message_id JOIN deliveries d ON d.message_id = r.message_id
       WHERE m.sender_user_id = ? AND ${ACTIVE} AND d.user_id IN (${chunk.map(() => "?").join(",")})
       GROUP BY d.user_id HAVING COUNT(*) >= ? LIMIT 1`,
    )
      .bind(sender.id, now, ...chunk, MAX_REPEATING_PER_RECIPIENT)
      .first<{ user_id: string }>();
    if (busy) {
      return { ok: false, reason: `a recipient already has ${MAX_REPEATING_PER_RECIPIENT} repeating urgent alerts from you` };
    }
  }
  return { ok: true };
}
