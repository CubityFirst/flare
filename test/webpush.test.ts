import { createECDH, createPublicKey, randomBytes, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
// @ts-expect-error no types published
import ece from "http_ece";
import { b64urlDecode, b64urlEncode } from "../worker/lib/encoding";
import { fitPayload } from "../worker/lib/fcm";
import { buildPushContent } from "../worker/lib/push";
import { encryptPayload, MAX_PLAINTEXT_BYTES, sendWebPush, vapidAuthorization } from "../worker/lib/webpush";

describe("web push encryption", () => {
  it("produces aes128gcm that a reference implementation decrypts", async () => {
    const ua = createECDH("prime256v1");
    ua.generateKeys();
    const auth = randomBytes(16);
    const message = JSON.stringify({ hello: "world", emoji: "🔥", n: 42 });

    const body = await encryptPayload(
      { p256dh: b64urlEncode(new Uint8Array(ua.getPublicKey())), auth: b64urlEncode(new Uint8Array(auth)) },
      new TextEncoder().encode(message) as Uint8Array<ArrayBuffer>,
    );
    const plain = ece.decrypt(Buffer.from(body), { version: "aes128gcm", privateKey: ua, authSecret: auth });
    expect(plain.toString("utf8")).toBe(message);
  });

  it("fits a 1500-character CJK message into one record that decrypts", async () => {
    const ua = createECDH("prime256v1");
    ua.generateKeys();
    const auth = randomBytes(16);
    // 1500 CJK characters are about 4.5 KB of UTF-8, more than a push message can carry.
    const json = fitPayload(
      { v: 1, title: "通知", body: "漢".repeat(1500), url: `https://example.com/${"a".repeat(1000)}` },
      MAX_PLAINTEXT_BYTES,
    );
    expect(new TextEncoder().encode(json).byteLength).toBeLessThanOrEqual(MAX_PLAINTEXT_BYTES);
    const body = await encryptPayload(
      { p256dh: b64urlEncode(new Uint8Array(ua.getPublicKey())), auth: b64urlEncode(new Uint8Array(auth)) },
      new TextEncoder().encode(json) as Uint8Array<ArrayBuffer>,
    );
    expect(body.byteLength).toBeLessThanOrEqual(4096);
    const plain = JSON.parse(ece.decrypt(Buffer.from(body), { version: "aes128gcm", privateKey: ua, authSecret: auth }).toString("utf8"));
    expect(plain.body.startsWith("漢")).toBe(true);
    expect(plain.body.endsWith("…")).toBe(true);
  });

  it("doesn't cut an emoji in half when truncating the body", () => {
    const c = buildPushContent({
      id: "m", title: null, body: `${"a".repeat(1498)}🔥🔥`, html: false, priority: 0,
      sound: null, soundUrl: null, url: null, appName: null, receipt: null,
    });
    expect(c.body).toBe(`${"a".repeat(1498)}…`);
  });

  it("doesn't mark a subscription gone when the payload can't be encrypted", async () => {
    const ua = createECDH("prime256v1");
    ua.generateKeys();
    const sub = {
      endpoint: "https://push.example.com/abc",
      p256dh: b64urlEncode(new Uint8Array(ua.getPublicKey())),
      auth: b64urlEncode(randomBytes(16)),
    };
    const r = await sendWebPush(sub, "漢".repeat(1500), { publicKey: "", privateKey: "", subject: "mailto:a@b.c" });
    expect(r.ok).toBe(false);
    expect(r.gone).toBe(false);
    expect(r.error).toMatch(/too large/i);
  });

  it("rejects malformed subscription keys", async () => {
    await expect(encryptPayload({ p256dh: "AAAA", auth: b64urlEncode(randomBytes(16)) }, new Uint8Array(1))).rejects.toThrow();
  });
});

describe("VAPID", () => {
  it("signs an ES256 JWT verifiable with the public key", async () => {
    const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"])) as CryptoKeyPair;
    const pub = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
    const jwk = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey;
    const keys = { publicKey: b64urlEncode(pub), privateKey: jwk.d!, subject: "mailto:test@example.com" };

    const header = await vapidAuthorization("https://push.example.com/abc/def", keys, 1_700_000_000_000);
    const m = /^vapid t=([^,]+), k=(.+)$/.exec(header)!;
    expect(m[2]).toBe(keys.publicKey);
    const [h, c, s] = m[1].split(".");
    const claims = JSON.parse(new TextDecoder().decode(b64urlDecode(c)));
    expect(claims).toEqual({ aud: "https://push.example.com", exp: 1_700_000_000 + 43200, sub: keys.subject });

    const key = createPublicKey({ key: { kty: "EC", crv: "P-256", x: b64urlEncode(pub.slice(1, 33)), y: b64urlEncode(pub.slice(33)) }, format: "jwk" });
    const ok = verify("sha256", Buffer.from(`${h}.${c}`), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(b64urlDecode(s)));
    expect(ok).toBe(true);
  });
});
