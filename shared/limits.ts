/**
 * Abuse limits, shared by the Worker (worker/lib/limits.ts) and the API docs page. They're set
 * well above anything a monitoring tool or script does, so they only stop a leaked key or a
 * runaway loop. The request rates must match the rate-limit bindings in cloudflare.config.ts.
 */

/**
 * Messages an account can send per minute, across all its API keys, the web and the app
 * (SEND_LIMIT binding). Counting per account rather than per key means creating more keys
 * doesn't raise the limit. Receipt polling and cancelling aren't counted.
 */
export const USER_REQUESTS_PER_MINUTE = 120;
/** App sign-in token exchanges per IP address per minute (TOKEN_LIMIT binding). */
export const TOKEN_REQUESTS_PER_MINUTE = 10;

/** Urgent alerts that repeat at once, per app. */
export const MAX_REPEATING_PER_APP = 10;
/** Urgent alerts that repeat at once, per sender across all their apps. */
export const MAX_REPEATING_PER_SENDER = 25;
/** Urgent alerts from one sender that repeat at once for any one recipient. */
export const MAX_REPEATING_PER_RECIPIENT = 5;
