import { beforeEach, describe, expect, it, vi } from "vitest";

// The routes import the urgent-alert Durable Object, whose base class only exists in the Workers runtime.
vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));

import { sha256Hex } from "../worker/lib/encoding";
import { api } from "../worker/routes/api";
import { sqliteEnv } from "./sqlite";

const ctx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;
const TOKEN = "test-token-0123456789abcdef";
let t: ReturnType<typeof sqliteEnv>;
let stored: Map<string, ArrayBuffer>;

async function upload(bytes: number[] | string, type: string, name = "Ping") {
  const form = new FormData();
  form.set("file", new File([typeof bytes === "string" ? bytes : new Uint8Array(bytes)], "ping", { type }));
  form.set("name", name);
  const res = await api.request(
    "/sounds",
    { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "x-flare": "1" }, body: form },
    { ...t.env, SOUNDS: { put: async (k: string, v: ArrayBuffer) => void stored.set(k, v) } } as unknown as Env,
    ctx,
  );
  return { status: res.status, text: await res.text() };
}

const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));

beforeEach(async () => {
  t = sqliteEnv();
  stored = new Map();
  const now = Date.now();
  t.db.exec(`
    INSERT INTO users (id, oidc_iss, oidc_sub, email, status, created_at) VALUES ('u1', 'i', 's', 'a@example.com', 'active', ${now});
    INSERT INTO sessions (id, user_id, created_at, expires_at, kind) VALUES ('${await sha256Hex(TOKEN)}', 'u1', ${now}, ${now + 1e9}, 'mobile');
  `);
});

describe("uploading a sound", () => {
  it.each([
    ["WAV", "audio/wav", [...ascii("RIFF"), 36, 0, 0, 0, ...ascii("WAVEfmt ")]],
    ["MP3 with tags", "audio/mpeg", [...ascii("ID3"), 4, 0, 0, 0, 0, 0, 0]],
    ["MP3 without tags", "audio/mpeg", [0xff, 0xfb, 0x90, 0x64]],
    ["OGG", "audio/ogg", [...ascii("OggS"), 0, 2, 0, 0]],
    ["WebM", "audio/webm", [0x1a, 0x45, 0xdf, 0xa3, 0x9f]],
    ["AAC", "audio/aac", [0xff, 0xf1, 0x50, 0x80]],
    ["M4A", "audio/x-m4a", [0, 0, 0, 32, ...ascii("ftypM4A ")]],
  ])("accepts %s", async (_, type, bytes) => {
    expect((await upload(bytes, type)).status).toBe(201);
    expect([...stored.values()].map((b) => [...new Uint8Array(b)])).toEqual([bytes]);
  });

  it.each([
    ["an empty file", "", /empty/],
    ["text named .mp3", "this is not audio", /isn't a sound/],
    ["UTF-16 text", [0xff, 0xfe, 0x68, 0x00, 0x69, 0x00], /isn't a sound/],
    ["a RIFF file that isn't WAVE", [...ascii("RIFF"), 0, 0, 0, 0, ...ascii("AVI ")], /isn't a sound/],
    ["zeroes", [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], /isn't a sound/],
  ])("refuses %s and stores nothing", async (_, bytes, error) => {
    const res = await upload(bytes, "audio/mpeg");
    expect(res.status).toBe(400);
    expect(res.text).toMatch(error);
    expect(stored.size).toBe(0);
    expect(t.db.prepare("SELECT COUNT(*) AS n FROM sounds").get()).toEqual({ n: 0 });
  });
});
