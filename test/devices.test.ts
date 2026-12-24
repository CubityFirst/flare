import { beforeEach, describe, expect, it, vi } from "vitest";

// The routes import the urgent-alert Durable Object, whose base class only exists in the Workers runtime.
vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));

import type { Device } from "../shared/types";
import { sha256Hex } from "../worker/lib/encoding";
import { api } from "../worker/routes/api";
import { sqliteEnv } from "./sqlite";

const ctx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;
const TOKEN = { alice: "alice-token-0123456789abcdef", bob: "bob-token-0123456789abcdef" };
type Person = keyof typeof TOKEN;
let t: ReturnType<typeof sqliteEnv>;

async function call<T>(as: Person, method: string, path: string, body?: unknown) {
  const res = await api.request(
    path,
    {
      method,
      headers: { authorization: `Bearer ${TOKEN[as]}`, "x-flare": "1", "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    t.env,
    ctx,
  );
  return { status: res.status, body: (await res.json()) as T };
}

const web = { subscription: { endpoint: "https://fcm.googleapis.com/fcm/send/abc", keys: { p256dh: "p".repeat(87), auth: "a".repeat(22) } } };
const phone = { fcm: { token: "t".repeat(140) } };
const register = async (as: Person, body: object) => {
  const res = await call<Device>(as, "POST", "/devices", body);
  expect(res.status).toBe(201);
  return res.body;
};

beforeEach(async () => {
  t = sqliteEnv();
  const now = Date.now();
  for (const id of ["alice", "bob"] as const) {
    t.db
      .prepare("INSERT INTO users (id, oidc_iss, oidc_sub, email, status, created_at) VALUES (?, 'i', ?, ?, 'active', 0)")
      .run(id, id, `${id}@example.com`);
    t.db
      .prepare("INSERT INTO sessions (id, user_id, created_at, expires_at, kind) VALUES (?, ?, ?, ?, 'mobile')")
      .run(await sha256Hex(TOKEN[id]), id, now, now + 1e9);
  }
});

describe.each([
  ["a browser", web],
  ["a phone", phone],
])("registering %s again", (_, endpoint) => {
  it("keeps the name and paused state the user chose", async () => {
    const first = await register("alice", { name: "Default name", ...endpoint });
    expect(first).toMatchObject({ name: "Default name", enabled: true });
    await call("alice", "PATCH", `/devices/${first.id}`, { name: "Bedside", enabled: false });

    const again = await register("alice", { name: "Default name", ...endpoint });
    expect(again).toMatchObject({ id: first.id, name: "Bedside", enabled: false });
    expect(await register("alice", { name: "Default name", enable: false, ...endpoint })).toMatchObject({ enabled: false });
  });

  it("turns it on and takes the new name when asked to", async () => {
    const first = await register("alice", { name: "Old", ...endpoint });
    await call("alice", "PATCH", `/devices/${first.id}`, { enabled: false });
    const again = await register("alice", { name: "New", enable: true, ...endpoint });
    expect(again).toMatchObject({ id: first.id, name: "New", enabled: true });
  });

  it("resets it when someone else signs in there", async () => {
    const first = await register("alice", { name: "Alice's", ...endpoint });
    await call("alice", "PATCH", `/devices/${first.id}`, { enabled: false });
    expect(await register("bob", { name: "Bob's", ...endpoint })).toMatchObject({ name: "Bob's", enabled: true });
    expect((await call<Device[]>("alice", "GET", "/devices")).body).toEqual([]);
  });
});

describe("when the push service swaps a device's endpoint", () => {
  const renewed = { subscription: { ...web.subscription, endpoint: "https://fcm.googleapis.com/fcm/send/new" } };
  const replaces = web.subscription.endpoint;

  it("keeps the same device, with its name and paused state", async () => {
    const first = await register("alice", { name: "Old", ...web });
    await call("alice", "PATCH", `/devices/${first.id}`, { name: "Kitchen", enabled: false });
    const again = await register("alice", { name: "Renewed subscription", replaces, ...renewed });
    expect(again).toMatchObject({ id: first.id, name: "Kitchen", enabled: false, endpoint: renewed.subscription.endpoint });
    expect((await call<Device[]>("alice", "GET", "/devices")).body).toHaveLength(1);
  });

  it("can't take over someone else's device", async () => {
    const alices = await register("alice", { name: "Alice's", ...web });
    expect((await register("bob", { name: "Bob's", replaces, ...renewed })).id).not.toBe(alices.id);
    expect((await call<Device[]>("alice", "GET", "/devices")).body).toMatchObject([{ id: alices.id, endpoint: replaces }]);
  });
});
