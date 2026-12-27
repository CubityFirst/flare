import {
  USER_REQUESTS_PER_MINUTE,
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

/** Fails with 429 when an account has sent too many messages in the last minute. */
export async function limitUser(env: Env, userId: string) {
  // Optional at runtime: tests and local tools may run without the binding.
  if (!(await allowed(env.SEND_LIMIT as Limiter | undefined, `user:${userId}`))) {
    fail(429, `Too many requests: an account can send ${USER_REQUESTS_PER_MINUTE} messages a minute`);
  }
}

/** Whether this IP address may exchange another app sign-in code right now. */
export function allowTokenExchange(env: Env, ip: string): Promise<boolean> {
  return allowed(env.TOKEN_LIMIT as Limiter | undefined, `ip:${ip}`);
}

/**
 * Caps on urgent alerts that repeat at once. Each repeating alert keeps a Durable Object timer
 * running, and repeats are what make an alarm hard to ignore, so the caps bound both cost and
 * abuse. Over a cap, the alert is still delivered once with a receipt; it just doesn't repeat.
 *
 * Returns the INSERT for a new receipt whose `retry_seconds` is the requested retry while every
 * cap has room, and 0 (not repeating) otherwise. It must run in the same D1 batch as the
 * message and its deliveries: a batch is one transaction and D1 runs one writer at a time, so
 * concurrent sends can't all see room under a cap and all start repeating.
 */
export function insertReceiptStatement(
  env: Env,
  r: {
    id: string;
    messageId: string;
    senderId: string;
    appId: string | null;
    retry: number;
    expireAt: number;
    callback: string | null;
    now: number;
  },
): D1PreparedStatement {
  // An alert counts while it can still repeat. Every count starts from those receipts, which
  // the receipts_repeating partial index (migrations/0004) covers, so the cost depends on how
  // many alerts are repeating, not on history. CROSS JOIN makes SQLite keep that order rather
  // than walk an app's or a user's whole history. The new message's own receipt doesn't exist yet.
  const repeating = `SELECT r.message_id FROM receipts r
    WHERE r.retry_seconds > 0 AND r.acknowledged_at IS NULL AND r.cancelled_at IS NULL
      AND r.expired_at IS NULL AND r.expire_at > ?`;
  return env.DB.prepare(
    `INSERT INTO receipts (id, message_id, retry_seconds, expire_at, callback_url, created_at, last_sent_at)
     VALUES (?, ?, CASE WHEN
       (? IS NULL OR (SELECT COUNT(*) FROM (${repeating}) a CROSS JOIN messages m ON m.id = a.message_id
                      WHERE m.app_id = ?) < ${MAX_REPEATING_PER_APP})
       AND (SELECT COUNT(*) FROM (${repeating}) a CROSS JOIN messages m ON m.id = a.message_id
            WHERE m.sender_user_id = ?) < ${MAX_REPEATING_PER_SENDER}
       AND NOT EXISTS (
         SELECT 1 FROM (${repeating}) a CROSS JOIN messages m ON m.id = a.message_id
           CROSS JOIN deliveries d ON d.message_id = a.message_id
         WHERE m.sender_user_id = ? AND d.notify = 1
           AND d.user_id IN (SELECT user_id FROM deliveries WHERE message_id = ? AND notify = 1)
         GROUP BY d.user_id HAVING COUNT(*) >= ${MAX_REPEATING_PER_RECIPIENT})
     THEN ? ELSE 0 END, ?, ?, ?, ?)
     RETURNING retry_seconds`,
  ).bind(
    r.id,
    r.messageId,
    r.appId,
    r.now,
    r.appId,
    r.now,
    r.senderId,
    r.now,
    r.senderId,
    r.messageId,
    r.retry,
    r.expireAt,
    r.callback,
    r.now,
    r.now,
  );
}

/** Explains an urgent alert whose repeats couldn't be scheduled. */
export const REPEATS_FAILED_WARNING =
  "Sent once without repeating: Flare couldn't schedule the repeats. The alert was delivered and can still be acknowledged.";

/** Explains an urgent alert that went out without repeating. */
export const NOT_REPEATING_WARNING =
  `Sent once without repeating: too many urgent alerts are already repeating (at most ${MAX_REPEATING_PER_APP} per app, ` +
  `${MAX_REPEATING_PER_SENDER} per sender and ${MAX_REPEATING_PER_RECIPIENT} from one sender to any one recipient).`;
