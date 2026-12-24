import { beforeEach, describe, expect, it, vi } from "vitest";

// The routes import the urgent-alert Durable Object, whose base class only exists in the Workers runtime.
vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));

import type { FeedPage } from "../shared/types";
import { sha256Hex } from "../worker/lib/encoding";
import { api } from "../worker/routes/api";
import { sqliteEnv } from "./sqlite";

const ctx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;
let t: ReturnType<typeof sqliteEnv>;

async function call(path: string, method = "GET") {
  return api.request(path, { method, headers: { authorization: "Bearer test-token-0123456789abcdef", "x-flare": "1" } }, t.env, ctx);
}
const feed = async (query = "") => (await (await call(`/feed${query}`)).json()) as FeedPage;

beforeEach(async () => {
  t = sqliteEnv();
  const now = Date.now();
  t.db.exec(`
    INSERT INTO users (id, oidc_iss, oidc_sub, email, status, created_at) VALUES ('u1', 'i', 's', 'a@example.com', 'active', ${now});
    INSERT INTO sessions (id, user_id, created_at, expires_at, kind) VALUES ('${await sha256Hex("test-token-0123456789abcdef")}', 'u1', ${now}, ${now + 1e9}, 'mobile');
    INSERT INTO messages (id, body, targets, created_at) VALUES ('m1', 'unread', '[]', ${now}), ('m2', 'read', '[]', ${now - 1});
    INSERT INTO deliveries (id, message_id, user_id, created_at, read_at) VALUES ('d1', 'm1', 'u1', ${now}, NULL), ('d2', 'm2', 'u1', ${now - 1}, ${now});
  `);
});

describe("archiving a message", () => {
  it("brings an unread message back unread, and a read one back read", async () => {
    for (const id of ["d1", "d2"]) expect((await call(`/feed/${id}/archive`, "POST")).status).toBe(200);
    expect(await feed()).toMatchObject({ items: [], unread: 0, archived: 2 });

    for (const id of ["d1", "d2"]) await call(`/feed/${id}/restore`, "POST");
    const page = await feed();
    expect(page.items.map((i) => [i.id, i.readAt !== null])).toEqual([["d1", false], ["d2", true]]);
    expect(page).toMatchObject({ unread: 1, archived: 0 });
  });

  it("leaves archived messages alone when marking everything read", async () => {
    await call("/feed/d1/archive", "POST");
    await call("/feed/read-all", "POST");
    await call("/feed/d1/restore", "POST");
    expect((await feed()).unread).toBe(1);
  });

  it("refuses to archive an urgent alert that is still waiting", async () => {
    t.db.exec(`INSERT INTO receipts (id, message_id, retry_seconds, expire_at, created_at) VALUES ('r1', 'm1', 60, ${Date.now() + 60_000}, 0)`);
    expect((await call("/feed/d1/archive", "POST")).status).toBe(409);
    expect((await feed()).items).toHaveLength(2);
  });
});
