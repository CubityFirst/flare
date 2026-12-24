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
import { sendMessage } from "../worker/lib/send";
import { sqliteEnv } from "./sqlite";

const ctx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;
const user = { id: "u1", role: "user", status: "active" } as unknown as UserRow;
const lastPush = () => vi.mocked(pushToTargets).mock.lastCall![2];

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
    expect(lastPush()).toMatchObject({ retry: 45, expireAt: expect.any(Number) });
  });

  it("leaves them out for an alert over the cap, which is only sent once", async () => {
    for (let i = 0; i < MAX_REPEATING_PER_RECIPIENT; i++) await sendMessage(env, ctx, user, null, { message: "x", priority: 2 });
    const res = await sendMessage(env, ctx, user, null, { message: "over", priority: 2 });
    expect(res.warning).toBeTruthy();
    expect(lastPush().receipt).toBe(res.receipt);
    expect(lastPush()).not.toHaveProperty("retry");
    expect(lastPush()).not.toHaveProperty("expireAt");
  });

  it("leaves them out for messages that aren't urgent", async () => {
    await sendMessage(env, ctx, user, null, { message: "x" });
    expect(lastPush()).not.toHaveProperty("retry");
  });
});
