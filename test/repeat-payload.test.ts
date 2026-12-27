import { beforeEach, describe, expect, it, vi } from "vitest";

// The send path imports the urgent-alert Durable Object, whose base class only exists in the Workers runtime.
vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));
vi.mock("../worker/lib/push", async (original) => ({
  ...(await original<typeof import("../worker/lib/push")>()),
  pushToTargets: vi.fn(async () => 1),
}));

import type { UserRow } from "../worker/lib/context";
import { MAX_REPEATING_PER_RECIPIENT } from "../worker/lib/limits";
import { pushToTargets } from "../worker/lib/push";
import { getReceipt, toReceipt } from "../worker/lib/receipts";
import { sendMessage } from "../worker/lib/send";
import { sqliteEnv } from "./sqlite";

const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;
/** The push goes out in the background, so let that finish first. */
const user = { id: "u1", role: "user", status: "active" } as unknown as UserRow;
const lastPush = async () => {
  await Promise.all(pending.splice(0));
  return vi.mocked(pushToTargets).mock.lastCall![2];
};

let env: Env;
beforeEach(() => {
  const t = sqliteEnv();
  t.db.exec("INSERT INTO users (id, oidc_iss, oidc_sub, status, created_at) VALUES ('u1', 'i', 's', 'active', 0)");
  env = t.env;
});

// The phone rings on its own when a repeat it was told to expect doesn't arrive.
describe("telling the phone about repeats", () => {
  it("includes the interval and expiry for an alert that repeats", async () => {
    await sendMessage(env, ctx, user, null, { message: "x", priority: 2, retry: 45, expire: 600 });
    expect(await lastPush()).toMatchObject({ retry: 45, expireAt: expect.any(Number) });
  });

  it("leaves them out for an alert over the cap, which is only sent once", async () => {
    for (let i = 0; i < MAX_REPEATING_PER_RECIPIENT; i++) await sendMessage(env, ctx, user, null, { message: "x", priority: 2 });
    const res = await sendMessage(env, ctx, user, null, { message: "over", priority: 2 });
    expect(res.warning).toBeTruthy();
    expect((await lastPush()).receipt).toBe(res.receipt);
    expect(await lastPush()).not.toHaveProperty("retry");
    expect(await lastPush()).not.toHaveProperty("expireAt");
  });

  it("leaves them out for messages that aren't urgent", async () => {
    await sendMessage(env, ctx, user, null, { message: "x" });
    expect(await lastPush()).not.toHaveProperty("retry");
  });

  it("leaves them out when the repeats couldn't be scheduled, and still answers success", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const start = vi.fn(async () => Promise.reject(new Error("unavailable")));
    env = { ...env, URGENT: { idFromName: (n: string) => n, get: () => ({ start }) } } as unknown as Env;
    const res = await sendMessage(env, ctx, user, null, { message: "x", priority: 2 });
    expect(res.warning).toMatch(/couldn't schedule/);
    expect(start).toHaveBeenCalledTimes(3);
    expect(await lastPush()).not.toHaveProperty("retry");
    // Nothing will repeat it, so it waits for an offline phone until the alert expires.
    expect(vi.mocked(pushToTargets).mock.lastCall![3]).toMatchObject({ ttl: 3600 });
    expect(toReceipt((await getReceipt(env, res.receipt!))!).repeating).toBe(false);
  });

  it("schedules the repeats when a second try works", async () => {
    const start = vi.fn(async () => {}).mockRejectedValueOnce(new Error("blip"));
    env = { ...env, URGENT: { idFromName: (n: string) => n, get: () => ({ start }) } } as unknown as Env;
    const res = await sendMessage(env, ctx, user, null, { message: "x", priority: 2 });
    expect(res.warning).toBeUndefined();
    expect(await lastPush()).toHaveProperty("retry", 60);
  });

  it("doesn't hold up the alert when scheduling hangs", async () => {
    vi.useFakeTimers();
    try {
      env = { ...env, URGENT: { idFromName: (n: string) => n, get: () => ({ start: () => new Promise(() => {}) }) } } as unknown as Env;
      vi.mocked(pushToTargets).mockClear();
      const sending = sendMessage(env, ctx, user, null, { message: "x", priority: 2 });
      await vi.advanceTimersByTimeAsync(1100);
      expect(pushToTargets).toHaveBeenCalledTimes(1);
      expect(await lastPush()).not.toHaveProperty("retry");
      await vi.advanceTimersByTimeAsync(3000);
      expect((await sending).warning).toMatch(/couldn't schedule/);
    } finally {
      vi.useRealTimers();
    }
  });
});
