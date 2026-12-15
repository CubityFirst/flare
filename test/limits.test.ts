import { describe, expect, it, vi } from "vitest";

// The routes import the urgent-alert Durable Object, whose base class only exists in the Workers runtime.
vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));

import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { AppRow, UserRow } from "../worker/lib/context";
import {
  allowTokenExchange,
  MAX_REPEATING_PER_APP,
  MAX_REPEATING_PER_RECIPIENT,
  MAX_REPEATING_PER_SENDER,
  insertReceiptStatement,
} from "../worker/lib/limits";
import { sendMessage } from "../worker/lib/send";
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

const ctx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;

/** Sends a message through the v1 API. The fake database fails past the limiter, which is fine here. */
function send(env: Env, key = "key") {
  return v1.request(
    "/messages",
    {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ message: "hi" }),
    },
    env,
    ctx,
  );
}

describe("per-account rate limit", () => {
  it("answers 429 once the key's owner passes the limit", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const env = { DB: keyDb, SEND_LIMIT: limiter(2) } as unknown as Env;
    expect((await send(env)).status).not.toBe(429);
    expect((await send(env)).status).not.toBe(429);
    const res = await send(env);
    expect(res.status).toBe(429);
    // The main app's error handler turns this into {"error": ...}; the sub-app alone answers in text.
    expect(await res.text()).toMatch(/Too many requests/);
  });

  it("answers in Pushover's error format on the Pushover endpoint", async () => {
    const env = { DB: keyDb, SEND_LIMIT: limiter(0) } as unknown as Env;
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

  it("counts every key of the same owner together", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const seen: string[] = [];
    const env = {
      DB: keyDb,
      SEND_LIMIT: { limit: async ({ key }: { key: string }) => (seen.push(key), { success: true }) },
    } as unknown as Env;
    await send(env, "key-one");
    await send(env, "key-two");
    expect(seen).toEqual(["user:u1", "user:u1"]);
  });

  it("doesn't count reading the API, so polling receipts can't block sends", async () => {
    const env = { DB: keyDb, SEND_LIMIT: limiter(0) } as unknown as Env;
    const res = await v1.request("/me", { headers: { authorization: "Bearer key" } }, env, ctx);
    expect(res.status).toBe(200);
  });

  it("lets requests through when the limiter itself fails", async () => {
    const broken = { limit: async () => Promise.reject(new Error("down")) };
    const env = { DB: keyDb, SEND_LIMIT: broken } as unknown as Env;
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await send(env)).status).not.toBe(429);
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

/**
 * A D1 stand-in over Node's built-in SQLite with the real migrations, so the cap's SQL runs
 * for real. `batch` runs in a transaction, like D1.
 */
function sqliteEnv() {
  const db = new DatabaseSync(":memory:");
  for (const f of readdirSync("migrations").sort()) db.exec(readFileSync(`migrations/${f}`, "utf8"));
  const statement = (sql: string, args: unknown[] = []) => ({
    bind: (...a: unknown[]) => statement(sql, a),
    first: async () => (db.prepare(sql).get(...(args as never[])) as unknown) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...(args as never[])) }),
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...(args as never[])).changes) } }),
    exec: () => ({ results: db.prepare(sql).all(...(args as never[])) }),
  });
  const started: string[] = [];
  const env = {
    DB: {
      prepare: (sql: string) => statement(sql),
      batch: async (stmts: ReturnType<typeof statement>[]) => {
        db.exec("BEGIN");
        try {
          const out = stmts.map((s) => s.exec());
          db.exec("COMMIT");
          return out;
        } catch (e) {
          db.exec("ROLLBACK");
          throw e;
        }
      },
    },
    URGENT: {
      idFromName: (name: string) => name,
      get: (id: string) => ({ start: async () => void started.push(id) }),
    },
  } as unknown as Env;
  return { db, env, started };
}

function user(id: string): UserRow {
  return { id, oidc_iss: "i", oidc_sub: id, email: `${id}@example.com`, name: id, picture: null, role: "user", status: "active", created_at: 0, last_login_at: Date.now() };
}

function setup() {
  const t = sqliteEnv();
  for (const id of ["alice", "bob", "carol"]) {
    const u = user(id);
    t.db.prepare("INSERT INTO users (id, oidc_iss, oidc_sub, email, role, status, created_at) VALUES (?, ?, ?, ?, 'user', 'active', 0)").run(u.id, u.oidc_iss, u.oidc_sub, u.email);
  }
  t.db.prepare("INSERT INTO groups (id, slug, name, created_at) VALUES ('g1', 'oncall', 'On call', 0)").run();
  for (const id of ["alice", "bob", "carol"]) {
    t.db.prepare("INSERT INTO group_members (group_id, user_id, created_at) VALUES ('g1', ?, 0)").run(id);
  }
  const app = (id: string, owner: string): AppRow => {
    t.db.prepare("INSERT INTO apps (id, user_id, name, created_at) VALUES (?, ?, ?, 0)").run(id, owner, id);
    return { id, user_id: owner, name: id, description: null, default_sound: null, default_priority: 0, created_at: 0 };
  };
  const urgent = (sender: string, a: AppRow | null, to: string) =>
    sendMessage(t.env, ctx, user(sender), a, { message: "Down", priority: 2, to });
  return { ...t, app, urgent };
}

describe("caps on repeating urgent alerts", () => {
  it("stops repeating at the per-app cap, but still delivers with a receipt", async () => {
    const t = setup();
    const a = t.app("a1", "alice");
    const results = [];
    for (let i = 0; i <= MAX_REPEATING_PER_APP; i++) {
      // A different recipient each time, so only the app cap applies.
      t.db.prepare("INSERT INTO users (id, oidc_iss, oidc_sub, email, role, status, created_at) VALUES (?, 'i', ?, ?, 'user', 'active', 0)").run(`u${i}`, `u${i}`, `u${i}@example.com`);
      t.db.prepare("INSERT INTO group_members (group_id, user_id, created_at) VALUES ('g1', ?, 0)").run(`u${i}`);
      results.push(await t.urgent("alice", a, `user:u${i}@example.com`));
    }
    expect(results.slice(0, MAX_REPEATING_PER_APP).every((r) => !r.warning)).toBe(true);
    const over = results[MAX_REPEATING_PER_APP];
    expect(over.receipt).toBeTruthy();
    expect(over.warning).toMatch(/without repeating/);
    // Another app of the same sender still repeats.
    expect((await t.urgent("alice", t.app("a2", "alice"), "user:u0@example.com")).warning).toBeUndefined();
  });

  it("stops repeating after five alerts from one sender to the same recipient", async () => {
    const t = setup();
    const a = t.app("a1", "alice");
    for (let i = 0; i < MAX_REPEATING_PER_RECIPIENT; i++) {
      expect((await t.urgent("alice", a, "user:bob@example.com")).warning).toBeUndefined();
    }
    const over = await t.urgent("alice", a, "user:bob@example.com");
    expect(over.receipt).toBeTruthy();
    expect(over.warning).toMatch(/without repeating/);
    expect(t.started).toHaveLength(MAX_REPEATING_PER_RECIPIENT);
    const row = t.db.prepare("SELECT retry_seconds FROM receipts WHERE id = ?").get(over.receipt!) as { retry_seconds: number };
    expect(row.retry_seconds).toBe(0);

    // Another sender still gets through to Bob, and Alice still reaches Carol.
    expect((await t.urgent("carol", t.app("c1", "carol"), "user:bob@example.com")).warning).toBeUndefined();
    expect((await t.urgent("alice", a, "user:carol@example.com")).warning).toBeUndefined();
  });

  it("frees a slot once an alert is acknowledged", async () => {
    const t = setup();
    const a = t.app("a1", "alice");
    const first = await t.urgent("alice", a, "user:bob@example.com");
    for (let i = 1; i < MAX_REPEATING_PER_RECIPIENT; i++) await t.urgent("alice", a, "user:bob@example.com");
    t.db.prepare("UPDATE receipts SET acknowledged_at = 1 WHERE id = ?").run(first.receipt!);
    expect((await t.urgent("alice", a, "user:bob@example.com")).warning).toBeUndefined();
  });

  it("doesn't count deliveries to a recipient who muted the group", async () => {
    const t = setup();
    t.db.prepare("UPDATE group_members SET muted = 1 WHERE user_id = 'bob'").run();
    const a = t.app("a1", "alice");
    for (let i = 0; i < MAX_REPEATING_PER_RECIPIENT; i++) await t.urgent("alice", a, "group:oncall");
    // Bob got those only in his feed, so a direct alert to him still repeats.
    const direct = await t.urgent("alice", t.app("a2", "alice"), "user:bob@example.com");
    expect(direct.warning).toBeUndefined();
  });

  it("doesn't repeat an alert that notifies nobody, or count it against the caps", async () => {
    const t = setup();
    t.db.prepare("UPDATE group_members SET muted = 1").run();
    const a = t.app("a1", "alice");
    for (let i = 0; i < MAX_REPEATING_PER_APP; i++) {
      const r = await t.urgent("alice", a, "group:oncall");
      expect(r.receipt).toBeTruthy();
      expect(r.warning).toBeUndefined();
    }
    expect(t.started).toHaveLength(0);
    // None of those took a place, so the app can still send an alert that repeats.
    expect((await t.urgent("alice", a, "user:bob@example.com")).warning).toBeUndefined();
    expect(t.started).toHaveLength(1);
  });

  it("counts from the repeating-receipts index, not from history", () => {
    const t = setup();
    let sql = "";
    const capture = { DB: { prepare: (q: string) => ((sql = q), { bind: () => ({}) }) } } as unknown as Env;
    insertReceiptStatement(capture, { id: "r", messageId: "m", senderId: "s", appId: "a", retry: 60, expireAt: 1, callback: null, now: 0 });
    const plan = (t.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(15).fill(0)) as { detail: string }[]).map((r) => r.detail);
    const receiptScans = plan.filter((d) => / r\b/.test(d) && /receipts|\br\b/.test(d));
    expect(receiptScans.length).toBeGreaterThanOrEqual(3);
    expect(receiptScans.every((d) => d.includes("receipts_repeating"))).toBe(true);
    expect(plan.some((d) => /SCAN m\b|SCAN messages/.test(d))).toBe(false);
  });

  it("stops repeating at the per-sender cap across apps", async () => {
    const t = setup();
    let warned = 0;
    for (let i = 0; i < MAX_REPEATING_PER_SENDER + 1; i++) {
      // A fresh app and recipient each time, so only the per-sender cap applies.
      t.db.prepare("INSERT INTO users (id, oidc_iss, oidc_sub, email, role, status, created_at) VALUES (?, 'i', ?, ?, 'user', 'active', 0)").run(`u${i}`, `u${i}`, `u${i}@example.com`);
      t.db.prepare("INSERT INTO group_members (group_id, user_id, created_at) VALUES ('g1', ?, 0)").run(`u${i}`);
      const res = await t.urgent("alice", t.app(`app${i}`, "alice"), `user:u${i}@example.com`);
      if (res.warning) warned++;
    }
    expect(warned).toBe(1);
  });
});
