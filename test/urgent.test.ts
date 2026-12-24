import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      public ctx: unknown,
      public env: unknown,
    ) {}
  },
}));
vi.mock("../worker/lib/push", async (original) => ({
  ...(await original<typeof import("../worker/lib/push")>()),
  pushToTargets: vi.fn(async () => 1),
}));

import { UrgentAlert } from "../worker/durable/urgent";
import { pushToTargets } from "../worker/lib/push";
import { sqliteEnv } from "./sqlite";

const T0 = 1_800_000_000_000;
const push = vi.mocked(pushToTargets);

/** A Durable Object with in-memory storage, and `fire` standing in for Cloudflare's alarm clock. */
function setup({ expire = 600 } = {}) {
  const t = sqliteEnv();
  t.db.exec(`
    INSERT INTO users (id, oidc_iss, oidc_sub, status, created_at) VALUES ('u1', 'i', 's', 'active', 0);
    INSERT INTO messages (id, sender_user_id, body, priority, targets, created_at) VALUES ('m1', 'u1', 'Down', 2, '[]', ${T0});
    INSERT INTO deliveries (id, message_id, user_id, created_at) VALUES ('d1', 'm1', 'u1', ${T0});
    INSERT INTO receipts (id, message_id, retry_seconds, expire_at, created_at) VALUES ('r1', 'm1', 60, ${T0 + expire * 1000}, ${T0});
  `);
  const data = new Map<string, unknown>();
  let alarm: number | null = null;
  const storage = {
    get: async (k: string) => data.get(k),
    put: async (k: string, v: unknown) => void data.set(k, v),
    setAlarm: async (at: number) => void (alarm = at),
    deleteAlarm: async () => void (alarm = null),
    deleteAll: async () => data.clear(),
  };
  const flaky = { down: false };
  const DB = {
    ...t.env.DB,
    prepare: (sql: string) => {
      if (flaky.down) throw new Error("D1 is down");
      return t.env.DB.prepare(sql);
    },
  };
  const alert = new (UrgentAlert as unknown as new (ctx: unknown, env: unknown) => UrgentAlert)({ storage }, { ...t.env, DB });
  const fire = async (late = 0) => {
    vi.setSystemTime(Math.max(Date.now(), alarm! + late));
    alarm = null;
    const run = alert.alarm();
    await vi.advanceTimersByTimeAsync(5000);
    await run;
  };
  const receipt = () => t.db.prepare("SELECT * FROM receipts WHERE id = 'r1'").get() as Record<string, number | null>;
  return { ...t, alert, data, fire, flaky, receipt, due: () => alarm && (alarm - T0) / 1000 };
}

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
  push.mockReset().mockResolvedValue(1);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.useRealTimers());

describe("urgent alert repeats", () => {
  it("stay on schedule however long sending takes", async () => {
    const a = setup();
    await a.alert.start("r1", 60, T0 + 600_000);
    push.mockImplementation(() => new Promise((r) => setTimeout(() => r(1), 4000)));
    await a.fire(200);
    expect(a.due()).toBe(120);
    await a.fire(200);
    expect(a.due()).toBe(180);
    expect(push.mock.calls.map((c) => c[2].attempt)).toEqual([2, 3]);
    expect(a.receipt()).toMatchObject({ sent_count: 3, last_sent_at: T0 + 120_200 });
  });

  it("skip a turn rather than ring twice in a row after a long delay", async () => {
    const a = setup();
    await a.alert.start("r1", 60, T0 + 600_000);
    await a.fire(55_000); // at 115 s, just before the 120 s turn
    expect(a.due()).toBe(180);
  });

  it("carry on after the database or the sending fails", async () => {
    const a = setup();
    await a.alert.start("r1", 60, T0 + 600_000);
    a.flaky.down = true;
    await a.fire();
    expect(push).not.toHaveBeenCalled();
    expect(a.due()).toBe(120);
    a.flaky.down = false;
    push.mockRejectedValueOnce(new Error("boom"));
    await a.fire();
    expect(a.due()).toBe(180);
    await a.fire();
    expect(push).toHaveBeenCalledTimes(2);
  });

  it("ring once when Cloudflare runs the same alarm twice", async () => {
    const a = setup();
    await a.alert.start("r1", 60, T0 + 600_000);
    await a.fire();
    await a.alert.alarm();
    expect(push).toHaveBeenCalledTimes(1);
    expect(a.due()).toBe(120);
  });

  it("don't come back when the alert is closed while a slow send is running", async () => {
    const a = setup();
    await a.alert.start("r1", 60, T0 + 600_000);
    push.mockImplementation(async () => {
      a.db.exec("UPDATE receipts SET acknowledged_at = 1 WHERE id = 'r1'");
      await a.alert.stop();
      return 1;
    });
    await a.fire();
    expect(a.due()).toBeNull();
    expect(a.data.size).toBe(0);
  });

  it("stop at the next alarm for an alert closed only in the database", async () => {
    const a = setup();
    await a.alert.start("r1", 60, T0 + 600_000);
    a.db.exec("UPDATE receipts SET cancelled_at = 1 WHERE id = 'r1'");
    await a.fire();
    expect(push).not.toHaveBeenCalled();
    expect(a.due()).toBeNull();
  });

  it("keep going for alerts started before the schedule was stored", async () => {
    const a = setup();
    await a.alert.start("r1", 60, T0 + 600_000);
    a.data.set("state", { receiptId: "r1", retrySeconds: 60, expireAt: T0 + 600_000 });
    await a.fire();
    expect(push).toHaveBeenCalledTimes(1);
    expect(a.due()).toBe(120);
  });

  it("end by marking the receipt expired, even if the database is down at first", async () => {
    const a = setup({ expire: 90 });
    await a.alert.start("r1", 60, T0 + 90_000);
    await a.fire();
    expect(a.due()).toBe(90);
    a.flaky.down = true;
    await a.fire();
    expect(a.due()).toBe(150);
    a.flaky.down = false;
    await a.fire();
    expect(a.receipt().expired_at).toBe(T0 + 150_000);
    expect(a.due()).toBeNull();
    expect(push).toHaveBeenCalledTimes(1);
  });
});
