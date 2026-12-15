import { describe, expect, it, vi } from "vitest";

// The routes import the urgent-alert Durable Object, whose base class only exists in the Workers runtime.
vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));

import {
  allowTokenExchange,
  MAX_REPEATING_PER_APP,
  MAX_REPEATING_PER_RECIPIENT,
  MAX_REPEATING_PER_SENDER,
  mayRepeat,
} from "../worker/lib/limits";
import { pushoverCompat, v1 } from "../worker/routes/v1";

/** A rate limiter that allows `n` calls per key. */
function limiter(n: number) {
  const seen = new Map<string, number>();
  return {
    limit: async ({ key }: { key: string }) => {
      seen.set(key, (seen.get(key) ?? 0) + 1);
      return { success: seen.get(key)! <= n };
    },
  };
}

/** A database whose API key lookup always finds the same active key. */
const keyDb = {
  prepare: () => ({
    bind: () => ({
      first: async () => ({
        key_id: "k1",
        last_used_at: Date.now(),
        id: "app1",
        user_id: "u1",
        name: "App",
        u_id: "u1",
        status: "active",
        role: "user",
      }),
    }),
  }),
};

describe("API key rate limit", () => {
  it("answers 429 once a key passes its limit", async () => {
    const env = { DB: keyDb, SEND_LIMIT: limiter(2) } as unknown as Env;
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;
    const get = () => v1.request("/me", { headers: { authorization: "Bearer key" } }, env, ctx);
    expect((await get()).status).toBe(200);
    expect((await get()).status).toBe(200);
    const res = await get();
    expect(res.status).toBe(429);
  });

  it("answers in Pushover's error format on the Pushover endpoint", async () => {
    const env = { DB: keyDb, SEND_LIMIT: limiter(0) } as unknown as Env;
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;
    const res = await pushoverCompat.request(
      "/messages.json",
      { method: "POST", body: new URLSearchParams({ token: "key", user: "me", message: "hi" }) },
      env,
      ctx,
    );
    expect(res.status).toBe(429);
    const body = (await res.json()) as { status: number; errors: string[] };
    expect(body.status).toBe(0);
    expect(body.errors[0]).toMatch(/Too many requests/);
  });

  it("lets requests through when the limiter itself fails", async () => {
    const broken = { limit: async () => Promise.reject(new Error("down")) };
    const env = { DB: keyDb, SEND_LIMIT: broken } as unknown as Env;
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await v1.request("/me", { headers: { authorization: "Bearer key" } }, env, ctx)).status).toBe(200);
  });
});

describe("token exchange rate limit", () => {
  it("is counted per IP address", async () => {
    const env = { TOKEN_LIMIT: limiter(1) } as unknown as Env;
    expect(await allowTokenExchange(env, "1.1.1.1")).toBe(true);
    expect(await allowTokenExchange(env, "1.1.1.1")).toBe(false);
    expect(await allowTokenExchange(env, "2.2.2.2")).toBe(true);
  });
});

describe("caps on repeating urgent alerts", () => {
  /** A database reporting these counts of active repeating alerts. */
  function db(app: number, sender: number, busyRecipient: string | null = null) {
    return {
      DB: {
        prepare: (sql: string) => ({
          bind: () => ({
            first: async () => (sql.includes("app_n") ? { app_n: app, sender_n: sender } : busyRecipient ? { user_id: busyRecipient } : null),
          }),
        }),
      },
    } as unknown as Env;
  }

  it("allows repeats under every cap", async () => {
    expect(await mayRepeat(db(0, 0), { id: "u1" }, "a1", ["u2"])).toEqual({ ok: true });
  });

  it("stops repeats at the per-app cap", async () => {
    const r = await mayRepeat(db(MAX_REPEATING_PER_APP, 0), { id: "u1" }, "a1", ["u2"]);
    expect(r.ok).toBe(false);
  });

  it("stops repeats at the per-sender cap, with or without an app", async () => {
    expect((await mayRepeat(db(0, MAX_REPEATING_PER_SENDER), { id: "u1" }, "a1", ["u2"])).ok).toBe(false);
    expect((await mayRepeat(db(0, MAX_REPEATING_PER_SENDER), { id: "u1" }, null, ["u2"])).ok).toBe(false);
  });

  it("stops repeats when a recipient already has too many from this sender", async () => {
    const r = await mayRepeat(db(0, 0, "u2"), { id: "u1" }, "a1", ["u2"]);
    expect(r).toEqual({ ok: false, reason: expect.stringContaining(String(MAX_REPEATING_PER_RECIPIENT)) });
  });
});
