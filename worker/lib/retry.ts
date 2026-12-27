export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Runs `fn`, trying again after each of `delays` (ms) while it throws. Throws the last error. */
export async function retry<T>(fn: () => Promise<T>, delays: number[] = [200, 800]): Promise<T> {
  for (const ms of delays) {
    try {
      return await fn();
    } catch {
      await sleep(ms);
    }
  }
  return fn();
}

/** How long one request to a push service may take. */
const ATTEMPT_MS = 10_000;
/** How long all attempts for one device may take together, waits included. */
const TOTAL_MS = 15_000;
const BACKOFF_MS = [500, 2000];
/** A push service asking for a longer wait than this isn't tried again. */
const MAX_RETRY_AFTER_MS = 5000;

const NO_ANSWER = "The push service didn't answer in time";

function retryAfterMs(res: Response): number {
  const v = res.headers.get("retry-after");
  if (!v) return 0;
  const ms = /^\d+$/.test(v.trim()) ? Number(v) * 1000 : Date.parse(v) - Date.now();
  return Number.isFinite(ms) ? Math.max(0, ms) : 0;
}

/**
 * Sends a request to a push service, trying again on 429, 5xx and connection errors. A request
 * that times out is not sent again: it may have been delivered, and a second copy would ring the
 * phone twice. Gives the last response whatever its status, or `error` when there was none.
 */
export async function fetchWithRetry(
  url: string,
  init: RequestInit,
  deadline = Infinity,
): Promise<{ res: Response; error?: undefined } | { res: null; error: string }> {
  deadline = Math.min(deadline, Date.now() + TOTAL_MS);
  for (let attempt = 0; ; attempt++) {
    const left = deadline - Date.now();
    if (left <= 0) return { res: null, error: NO_ANSWER };

    let result: { res: Response } | { res: null; error: string };
    let wait = BACKOFF_MS[attempt] ?? Infinity;
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(Math.min(ATTEMPT_MS, left)) });
      if (res.status !== 429 && res.status < 500) return { res };
      const asked = retryAfterMs(res);
      wait = asked > MAX_RETRY_AFTER_MS ? Infinity : Math.max(wait, asked);
      result = { res };
    } catch (e) {
      const { name, message } = e as Error;
      if (name === "TimeoutError" || name === "AbortError") return { res: null, error: NO_ANSWER };
      result = { res: null, error: message };
    }
    if (Date.now() + wait >= deadline) return result;
    // An unread body keeps its connection open, and a Worker only gets a few at once.
    await result.res?.body?.cancel().catch(() => {});
    await sleep(wait);
  }
}
