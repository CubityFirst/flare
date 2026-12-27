import { beforeEach, describe, expect, it, vi } from "vitest";

// The routes import the urgent-alert Durable Object, whose base class only exists in the Workers runtime.
vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));

import type { FeedPage } from "../shared/types";
import { sha256Hex } from "../worker/lib/encoding";
import { api } from "../worker/routes/api";
import { sqliteEnv } from "./sqlite";

const ctx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;
const TOKEN = "test-token-0123456789abcdef";
const now = Date.now();
let t: ReturnType<typeof sqliteEnv>;

async function call(path: string, method = "GET", body?: unknown) {
  const headers: Record<string, string> = { authorization: `Bearer ${TOKEN}`, "x-flare": "1" };
  if (body !== undefined) headers["content-type"] = "application/json";
  return api.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }, t.env, ctx);
}
const feed = async (query = "") => (await (await call(`/feed${query}`)).json()) as FeedPage;
const ids = (page: FeedPage) => page.items.map((i) => i.id);

/** Adds a message with a delivery `d-<id>` for u1. */
function message(id: string, o: { at?: number; read?: boolean; archivedAt?: number; ttlEnds?: number; from?: string; user?: string } = {}) {
  const at = o.at ?? now;
  t.db
    .prepare("INSERT INTO messages (id, body, targets, sender_user_id, created_at, expires_at) VALUES (?, 'x', '[]', ?, ?, ?)")
    .run(id, o.from ?? null, at, o.ttlEnds ?? null);
  t.db
    .prepare("INSERT INTO deliveries (id, message_id, user_id, created_at, read_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(`d-${id}`, id, o.user ?? "u1", at, o.read ? now : null, o.archivedAt ?? null);
}
function receipt(message: string, o: { expireAt?: number; retry?: number; closed?: "acknowledged_at" | "cancelled_at" | "expired_at" } = {}) {
  t.db
    .prepare("INSERT INTO receipts (id, message_id, retry_seconds, expire_at, created_at) VALUES (?, ?, ?, ?, ?)")
    .run(`r-${message}`, message, o.retry ?? 60, o.expireAt ?? now + 600_000, now);
  if (o.closed) t.db.exec(`UPDATE receipts SET ${o.closed} = ${now} WHERE id = 'r-${message}'`);
}

beforeEach(async () => {
  t = sqliteEnv();
  t.db.exec(`
    INSERT INTO users (id, oidc_iss, oidc_sub, email, status, created_at) VALUES
      ('u1', 'i', 's1', 'a@example.com', 'active', ${now}), ('u2', 'i', 's2', 'b@example.com', 'active', ${now});
    INSERT INTO sessions (id, user_id, created_at, expires_at, kind) VALUES ('${await sha256Hex(TOKEN)}', 'u1', ${now}, ${now + 1e9}, 'mobile');
  `);
});

describe("waiting urgent alerts", () => {
  it("lists them on the first page however many newer messages there are", async () => {
    message("old", { at: now - 1000, read: true });
    receipt("old");
    for (let i = 0; i < 40; i++) message(`m${i}`, { at: now + i });
    const first = await feed();
    expect(first.urgent.map((i) => i.id)).toEqual(["d-old"]);
    expect(ids(first)).not.toContain("d-old");
    expect((await feed("?unread=1")).urgent).toHaveLength(1);
    expect((await feed(`?cursor=${first.nextCursor}`)).urgent).toEqual([]);
    expect((await feed("?archived=1")).urgent).toEqual([]);
  });

  it("leaves out alerts that are closed, over, archived or someone else's", async () => {
    for (const closed of ["acknowledged_at", "cancelled_at", "expired_at"] as const) {
      message(closed);
      receipt(closed, { closed });
    }
    message("over");
    receipt("over", { expireAt: now - 1 });
    message("archived", { archivedAt: now });
    receipt("archived");
    message("theirs", { user: "u2" });
    receipt("theirs");
    expect((await feed()).urgent).toEqual([]);
  });

  it("includes alerts sent only once, and ones whose message has passed its ttl", async () => {
    message("once", { at: now - 1 });
    receipt("once", { retry: 0 });
    message("ttl", { at: now - 2, ttlEnds: now - 1 });
    receipt("ttl");
    expect((await feed()).urgent.map((i) => i.id)).toEqual(["d-once", "d-ttl"]);
  });

  it("returns at most the 20 newest", async () => {
    for (let i = 0; i < 25; i++) {
      message(`m${i}`, { at: now + i });
      receipt(`m${i}`);
    }
    const { urgent } = await feed();
    expect(urgent).toHaveLength(20);
    expect(urgent[0].id).toBe("d-m24");
  });
});

describe("feed pages", () => {
  it("walks every message once, also when many share a timestamp", async () => {
    for (let i = 0; i < 25; i++) message(`m${i}`, { at: now + Math.floor(i / 10) });
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: FeedPage = await feed(`?limit=4${cursor ? `&cursor=${cursor}` : ""}`);
      seen.push(...ids(page));
      cursor = page.nextCursor;
    } while (cursor);
    const expected = t.db.prepare("SELECT id FROM deliveries ORDER BY created_at DESC, id DESC").all() as { id: string }[];
    expect(seen).toEqual(expected.map((r) => r.id));
  });

  it("counts only on the first page, and stops counting the archive at 101", async () => {
    for (let i = 0; i < 3; i++) message(`m${i}`, { at: now + i });
    message("gone", { ttlEnds: now - 1 });
    for (let i = 0; i < 120; i++) message(`a${i}`, { archivedAt: now });
    const first = await feed("?limit=2");
    expect(first).toMatchObject({ unread: 3, archived: 101 });
    expect(await feed(`?limit=2&cursor=${first.nextCursor}`)).toMatchObject({ unread: null, archived: null });
    expect(await feed("?archived=1")).toMatchObject({ unread: 3, archived: 101 });
    expect(await (await call("/feed/count")).json()).toEqual({ unread: 3 });
  });

  it("rejects a broken cursor", async () => {
    expect((await call("/feed?cursor=nope_x")).status).toBe(400);
  });

  it("says which messages are your own", async () => {
    message("mine", { at: now + 2, from: "u1" });
    message("theirs", { at: now + 1, from: "u2" });
    message("unknown");
    expect((await feed()).items.map((i) => i.fromMe)).toEqual([true, false, false]);
  });

  it("works before the feed indexes exist", async () => {
    for (const name of ["deliveries_inbox", "deliveries_archive", "deliveries_unread", "receipts_waiting"]) t.db.exec(`DROP INDEX ${name}`);
    message("a");
    receipt("a");
    expect(await feed()).toMatchObject({ unread: 1, archived: 0, items: [{ id: "d-a" }], urgent: [{ id: "d-a" }] });
  });
});

describe("marking everything read", () => {
  beforeEach(() => {
    message("seen", { at: now - 10 });
    message("newest", { at: now });
    message("later", { at: now + 10 });
  });
  const unread = async () => ids(await feed("?unread=1"));

  it("leaves messages newer than `before` unread", async () => {
    expect((await call("/feed/read-all", "POST", { before: now })).status).toBe(200);
    expect(await unread()).toEqual(["d-later"]);
  });

  it("marks everything without a body, or with an empty one, as older clients send", async () => {
    await call("/feed/read-all", "POST");
    expect(await unread()).toEqual([]);
    await call("/feed/d-seen/unread", "POST");
    await call("/feed/read-all", "POST", {});
    expect(await unread()).toEqual([]);
  });

  it("refuses a `before` that isn't a number, rather than marking everything", async () => {
    expect((await call("/feed/read-all", "POST", { before: "yesterday" })).status).toBe(400);
    expect(await unread()).toHaveLength(3);
  });
});

describe("archiving read messages", () => {
  it("says how many it archived, and undoing it brings back only those", async () => {
    message("read1", { at: now + 1, read: true });
    message("read2", { at: now, read: true });
    message("unread", { at: now - 1 });
    message("waiting", { at: now - 2, read: true });
    receipt("waiting");
    message("before", { archivedAt: now - 5000, read: true });
    message("theirs", { user: "u2", read: true });

    const res = (await (await call("/feed/archive-read", "POST")).json()) as { ok: boolean; at: number; count: number };
    expect(res).toMatchObject({ ok: true, count: 2 });
    expect(ids(await feed())).toEqual(["d-unread", "d-waiting"]);

    // Someone else's message archived at the same moment stays where it is.
    t.db.exec(`UPDATE deliveries SET deleted_at = ${res.at} WHERE id = 'd-theirs'`);
    expect((await call("/feed/restore-batch", "POST", { at: res.at })).status).toBe(200);
    expect(ids(await feed())).toEqual(["d-read1", "d-read2", "d-unread", "d-waiting"]);
    expect(ids(await feed("?archived=1"))).toEqual(["d-before"]);
    expect(t.db.prepare("SELECT deleted_at FROM deliveries WHERE id = 'd-theirs'").get()).toEqual({ deleted_at: res.at });
  });

  it("needs to be told which batch to restore", async () => {
    expect((await call("/feed/restore-batch", "POST", {})).status).toBe(400);
  });
});
