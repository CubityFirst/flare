import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { b64urlEncode } from "../worker/lib/encoding";
import { clearFcmCache, sendFcm } from "../worker/lib/fcm";
import { buildPushContent, pushToTargets } from "../worker/lib/push";
import { fetchWithRetry } from "../worker/lib/retry";
import { sqliteEnv } from "./sqlite";

const raw = async (k: CryptoKey) => b64urlEncode(new Uint8Array((await crypto.subtle.exportKey("raw", k)) as ArrayBuffer));
const content = buildPushContent({
  id: "m1", title: "Down", body: "x", html: false, priority: 2, sound: null, soundUrl: null, url: null, appName: null, receipt: "r1",
});

let vapid: Record<string, string>;
let p256dh: string;
let serviceAccount: string;
beforeAll(async () => {
  const sign = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", sign.privateKey)) as JsonWebKey;
  vapid = { VAPID_PUBLIC_KEY: await raw(sign.publicKey), VAPID_PRIVATE_KEY: jwk.d!, VAPID_SUBJECT: "mailto:a@example.com" };
  const ua = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  p256dh = await raw(ua.publicKey);
  const rsa = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"],
  )) as CryptoKeyPair;
  const pkcs8 = Buffer.from((await crypto.subtle.exportKey("pkcs8", rsa.privateKey)) as ArrayBuffer).toString("base64");
  serviceAccount = JSON.stringify({ project_id: "p", client_email: "f@p", private_key: `-----BEGIN PRIVATE KEY-----\n${pkcs8}\n-----END PRIVATE KEY-----` });
});

beforeEach(() => {
  clearFcmCache();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  // The real one runs on a timer the tests can't move.
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const c = new AbortController();
    setTimeout(() => c.abort(new DOMException("timed out", "TimeoutError")), ms);
    return c.signal;
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Runs `p` to the end, moving the clock along while it waits. */
async function finish<T>(p: Promise<T>): Promise<T> {
  let done = false;
  void p.then(() => (done = true), () => (done = true));
  while (!done) {
    await vi.advanceTimersByTimeAsync(100);
    await new Promise((r) => setImmediate(r));
  }
  return p;
}
/** A server that never answers. */
const hang = (init?: RequestInit) =>
  new Promise<Response>((_, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason)));

describe("sending to several devices", () => {
  it("keeps every other device's result when some stall, fail or are gone", async () => {
    // Encrypting takes real time, which a fake clock would run far ahead of, so shorten the wait instead.
    vi.useRealTimers();
    const allowed: number[] = [];
    vi.mocked(AbortSignal.timeout).mockImplementation((ms) => {
      allowed.push(ms);
      const c = new AbortController();
      setTimeout(() => c.abort(new DOMException("timed out", "TimeoutError")), 50);
      return c.signal;
    });
    const t = sqliteEnv();
    t.db.exec("INSERT INTO users (id, oidc_iss, oidc_sub, status, created_at) VALUES ('u1', 'i', 's', 'active', 0)");
    const add = (id: string, endpoint: string) =>
      t.db
        .prepare("INSERT INTO devices (id, user_id, name, kind, endpoint, p256dh, auth, created_at) VALUES (?, 'u1', ?, 'webpush', ?, ?, ?, 0)")
        .run(id, id, endpoint, p256dh, b64urlEncode(new Uint8Array(16)));
    // More stalled ones than are sent to at once, ahead of the rest.
    for (let i = 0; i < 7; i++) add(`a-stall${i}`, `https://push.example/stall/${i}`);
    add("b-invalid", "not a url");
    add("c-gone", "https://push.example/gone");
    add("d-refused", "https://push.example/refused");
    add("e-ok", "https://push.example/ok");
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/stall/")) return hang(init);
      if (url.endsWith("/gone")) return new Response(null, { status: 410 });
      if (url.endsWith("/refused")) return new Response("bad key", { status: 403 });
      return new Response(null, { status: 201 });
    }));

    const sent = await pushToTargets({ ...t.env, ...vapid } as unknown as Env, [{ deliveryId: "d1", userId: "u1" }], content);
    expect(sent).toBe(1);
    expect(Math.max(...allowed)).toBeLessThanOrEqual(10_000);
    const rows = t.db.prepare("SELECT id, last_error AS e, last_push_at AS at FROM devices ORDER BY id").all() as { id: string; e: string | null; at: number | null }[];
    const by = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(by["a-stall0"].e).toMatch(/didn't answer in time/);
    expect(by["a-stall6"].e).toMatch(/didn't answer in time/);
    expect(by["b-invalid"].e).toBeTruthy();
    expect(by["c-gone"]).toBeUndefined();
    expect(by["d-refused"].e).toBe("403 bad key");
    expect(by["e-ok"].e).toBeNull();
    expect(by["e-ok"].at).toBeTruthy();
  });
});

describe("trying again", () => {
  const run = async (...answers: (() => Response | Promise<Response>)[]) => {
    const mock = vi.fn(async (_url: string, init?: RequestInit) => (answers[mock.mock.calls.length - 1] ?? (() => hang(init)))());
    vi.stubGlobal("fetch", mock);
    const started = Date.now();
    const out = await finish(fetchWithRetry("https://push.example/", {}));
    return { status: out.res?.status, error: out.error, calls: mock.mock.calls.length, ms: Date.now() - started };
  };
  const answer = (status: number, headers = {}) => () => new Response(null, { status, headers });
  const refuse = () => Promise.reject(new TypeError("connection refused"));

  it("sends again after 5xx, 429 and connection errors, at most twice", async () => {
    expect(await run(answer(503), answer(201))).toMatchObject({ status: 201, calls: 2 });
    expect(await run(refuse, answer(429), answer(201))).toMatchObject({ status: 201, calls: 3 });
    expect(await run(answer(500), answer(500), answer(500), answer(201))).toMatchObject({ status: 500, calls: 3 });
  });

  it("never sends again after a refusal, or a timeout that may have been delivered", async () => {
    for (const status of [400, 403, 404, 410]) expect(await run(answer(status), answer(201))).toMatchObject({ status, calls: 1 });
    const stalled = await run();
    expect(stalled).toMatchObject({ error: expect.stringMatching(/in time/), calls: 1 });
    expect(stalled.ms).toBeLessThan(11_000);
  });

  it("stops at the deadline of the whole send, even part-way through a request", async () => {
    vi.stubGlobal("fetch", vi.fn((_: string, init?: RequestInit) => hang(init)));
    const started = Date.now();
    const out = await finish(fetchWithRetry("https://push.example/", {}, started + 3000));
    expect(out.error).toMatch(/in time/);
    expect(Date.now() - started).toBeLessThan(3500);
    expect((await fetchWithRetry("https://push.example/", {}, Date.now() - 1)).error).toMatch(/in time/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("waits as long as a short Retry-After asks, and gives up on a long one", async () => {
    const short = await run(answer(429, { "retry-after": "3" }), answer(201));
    expect(short).toMatchObject({ status: 201, calls: 2 });
    expect(short.ms).toBeGreaterThanOrEqual(3000);
    expect(await run(answer(429, { "retry-after": "60" }), answer(201))).toMatchObject({ status: 429, calls: 1 });
  });
});

describe("FCM sign-in", () => {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const google = (send: (auth: string) => Response) => {
    let tokens = 0;
    const auths: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      if (url.includes("oauth2")) return json({ access_token: `t${++tokens}`, expires_in: 3600 });
      const auth = (init.headers as Record<string, string>).authorization;
      auths.push(auth);
      return send(auth);
    }));
    return { auths, tokens: () => tokens };
  };
  const env = () => ({ FCM_SERVICE_ACCOUNT: serviceAccount }) as unknown as Env;
  const sendMany = (n: number) => Promise.all(Array.from({ length: n }, (_, i) => sendFcm(env(), `d${i}`, { body: "x" }, { highPriority: true })));
  // Signing takes real time, which a fake clock would run far ahead of.
  beforeEach(() => void vi.useRealTimers());

  it("asks for one token however many devices are waiting", async () => {
    const g = google(() => json({}));
    expect((await sendMany(8)).every((r) => r.ok)).toBe(true);
    expect(g.tokens()).toBe(1);
  });

  it("gets a new token once and sends again when the old one is refused", async () => {
    const g = google((auth) => (auth === "Bearer t1" ? json({ error: { status: "UNAUTHENTICATED" } }, 401) : json({})));
    expect((await sendMany(5)).every((r) => r.ok)).toBe(true);
    expect(g.tokens()).toBe(2);
    expect(g.auths).toHaveLength(10);
  });

  it("gives up after one new token", async () => {
    const g = google(() => json({ error: { status: "UNAUTHENTICATED" } }, 401));
    expect(await sendMany(1)).toMatchObject([{ ok: false, gone: false, error: "FCM 401 UNAUTHENTICATED" }]);
    expect(g.auths).toHaveLength(2);
  });

  it("reports a sign-in that never answers", async () => {
    vi.mocked(AbortSignal.timeout).mockImplementation(() => AbortSignal.abort(new DOMException("timed out", "TimeoutError")));
    vi.stubGlobal("fetch", vi.fn(async (_: string, init: RequestInit) => init.signal!.throwIfAborted()));
    expect(await sendMany(2)).toMatchObject(Array(2).fill({ ok: false, error: "FCM auth failed: The push service didn't answer in time" }));
  });
});
