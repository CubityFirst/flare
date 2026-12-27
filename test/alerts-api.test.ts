import { beforeEach, describe, expect, it, vi } from "vitest";

// The Worker exports the urgent-alert Durable Object, whose base class only exists in the Workers runtime.
vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));

import { BUILTIN_SOUND_SLUGS, PUSHOVER_SOUNDS } from "../shared/sounds";
import type { Receipt } from "../shared/types";
import worker from "../worker/index";
import { sha256Hex } from "../worker/lib/encoding";
import { sqliteEnv } from "./sqlite";

let t: ReturnType<typeof sqliteEnv>;
let pending: Promise<unknown>[];

async function call(path: string, init: { method?: string; headers?: Record<string, string>; body?: BodyInit } = {}) {
  const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException: () => {}, props: {} };
  const res = await worker.fetch(new Request(`https://flare.test${path}`, init), t.env, ctx as unknown as ExecutionContext);
  await Promise.all(pending.splice(0));
  return res;
}
const session = { authorization: "Bearer test-token-0123456789abcdef", "x-flare": "1" };
const asUser = (path: string, method = "GET") => call(path, { method, headers: session });
const asApp = (path: string, method = "GET", body?: object) =>
  call(path, { method, headers: { authorization: "Bearer key", "content-type": "application/json" }, body: body && JSON.stringify(body) });
const pushover = (fields: Record<string, string>) =>
  call("/1/messages.json", { method: "POST", body: new URLSearchParams({ token: "key", user: "me", message: "x", ...fields }) });

beforeEach(async () => {
  t = sqliteEnv();
  pending = [];
  const now = Date.now();
  t.db.exec(`
    INSERT INTO users (id, oidc_iss, oidc_sub, email, status, created_at) VALUES ('u1', 'i', 's', 'a@example.com', 'active', ${now});
    INSERT INTO sessions (id, user_id, created_at, expires_at, kind) VALUES ('${await sha256Hex("test-token-0123456789abcdef")}', 'u1', ${now}, ${now + 1e9}, 'mobile');
    INSERT INTO apps (id, user_id, name, created_at) VALUES ('a1', 'u1', 'Backup', ${now}), ('a2', 'u1', 'Other', ${now});
    INSERT INTO api_keys (id, app_id, hash, prefix, created_at) VALUES ('k1', 'a1', '${await sha256Hex("key")}', 'fl', ${now});
  `);
});

const urgent = async () => ((await (await asApp("/api/v1/messages", "POST", { message: "Down", priority: 2 })).json()) as { receipt: string }).receipt;
const receipt = async (id: string) => (await (await asApp(`/api/v1/receipts/${id}`)).json()) as Receipt;

describe("closing an urgent alert", () => {
  it("stops the repeats and says so in the receipt", async () => {
    const [acked, cancelled, expired] = [await urgent(), await urgent(), await urgent()];
    expect(await receipt(acked)).toMatchObject({ repeating: true, acknowledged: false });

    expect((await asUser(`/api/receipts/${acked}/ack`, "POST")).status).toBe(200);
    expect(await receipt(acked)).toMatchObject({ repeating: false, acknowledged: true, acknowledgedBy: "u1" });
    expect(t.db.prepare("SELECT COUNT(*) AS n FROM deliveries WHERE read_at IS NOT NULL").get()).toEqual({ n: 1 });
    expect((await asUser(`/api/receipts/${acked}/ack`, "POST")).status).toBe(409);

    expect(await (await asApp(`/api/v1/receipts/${cancelled}/cancel`, "POST")).json()).toEqual({ ok: true, cancelled: true });
    expect(await receipt(cancelled)).toMatchObject({ repeating: false, cancelled: true });
    expect(t.stopped).toEqual([acked, cancelled]);

    t.db.prepare("UPDATE receipts SET expire_at = 1 WHERE id = ?").run(expired);
    expect(await receipt(expired)).toMatchObject({ repeating: false, expired: true });
  });

  it("happens to an app's open alerts when the app is deleted", async () => {
    const [open, acked] = [await urgent(), await urgent()];
    await asUser(`/api/receipts/${acked}/ack`, "POST");
    t.stopped.length = 0;
    t.db.exec(`
      INSERT INTO messages (id, app_id, sender_user_id, body, targets, created_at) VALUES ('other', 'a2', 'u1', 'x', '[]', 0);
      INSERT INTO receipts (id, message_id, retry_seconds, expire_at, created_at) VALUES ('r-other', 'other', 60, ${Date.now() + 1e6}, 0);
    `);

    expect((await asUser("/api/apps/a1", "DELETE")).status).toBe(200);
    expect(t.stopped).toEqual([open]);
    const cancelled = t.db.prepare("SELECT id FROM receipts WHERE cancelled_at IS NOT NULL").all();
    expect(cancelled).toEqual([{ id: open }]);
    expect(t.db.prepare("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 3 });
  });
});

describe("Pushover sound names", () => {
  const lastSound = () => t.db.prepare("SELECT sound, sound_url FROM messages ORDER BY rowid DESC LIMIT 1").get();

  it("play a Flare sound that exists", async () => {
    // https://pushover.net/api#sounds
    const names = "pushover bike bugle cashregister classical cosmic falling gamelan incoming intermission magic mechanical pianobar siren spacealarm tugboat alien climb persistent echo updown vibrate none".split(" ");
    for (const sound of names) {
      expect((await pushover({ sound })).status).toBe(200);
      const got = lastSound() as { sound: string };
      expect(BUILTIN_SOUND_SLUGS.has(got.sound)).toBe(true);
      expect(got.sound).toBe(PUSHOVER_SOUNDS[sound] ?? sound);
    }
    expect([PUSHOVER_SOUNDS.vibrate, PUSHOVER_SOUNDS.pushover]).toEqual(["none", "flare"]);
  });

  it("give way to your own sound with that name", async () => {
    t.db.exec("INSERT INTO sounds (id, user_id, slug, name, r2_key, content_type, size, created_at) VALUES ('s1', 'u1', 'bike', 'Bike', 'k', 'audio/mpeg', 1, 0)");
    await pushover({ sound: "Bike" });
    expect(lastSound()).toEqual({ sound: "bike", sound_url: "/api/sounds/s1/file" });
  });

  it("fall back to the default sound when unknown, and still deliver", async () => {
    for (const sound of ["my-pushover-upload", "constructor", "x".repeat(200)]) {
      expect((await pushover({ sound })).status).toBe(200);
      expect(lastSound()).toEqual({ sound: null, sound_url: null });
    }
    t.db.exec("UPDATE apps SET default_sound = 'klaxon' WHERE id = 'a1'");
    await pushover({ sound: "my-pushover-upload" });
    expect(lastSound()).toEqual({ sound: "klaxon", sound_url: null });
  });

  it("are still refused by Flare's own API", async () => {
    expect((await asApp("/api/v1/messages", "POST", { message: "x", sound: "bike" })).status).toBe(400);
  });
});

describe("addresses that don't exist", () => {
  it("answer 404 without signing in", async () => {
    for (const path of ["/api/nope", "/api/v1/message", "/api/v2/messages"]) {
      const res = await call(path);
      expect([path, res.status, await res.json()]).toEqual([path, 404, { error: "Not found" }]);
    }
    const compat = await call("/1/message.json", { method: "POST" });
    expect([compat.status, await compat.json()]).toMatchObject([404, { status: 0, errors: ["Not found"] }]);
  });

  it("answer 405 for the wrong method, naming the right ones", async () => {
    const res = await call("/api/v1/messages");
    expect([res.status, res.headers.get("allow")]).toEqual([405, "POST"]);
    expect((await call("/1/messages.json")).status).toBe(405);
    const app = await call("/api/apps/a1", { method: "PUT" });
    expect([app.status, app.headers.get("allow")]).toEqual([405, "PATCH, DELETE"]);
  });

  it("don't change what a real address answers, or say whether an item exists", async () => {
    for (const path of ["/api/feed", "/api/feed/nope", "/api/apps", "/api/v1/me", "/api/v1/receipts/nope"]) {
      expect([path, (await call(path)).status]).toEqual([path, 401]);
    }
    expect((await call("/api/config", { method: "HEAD" })).status).toBe(200);
    expect((await asUser("/api/feed")).status).toBe(200);
  });
});
