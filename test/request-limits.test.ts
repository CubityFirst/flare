import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { describe, expect, it, vi } from "vitest";
// The routes import the urgent-alert Durable Object, whose base class only exists in the Workers runtime.
vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));

import { type AppEnv, flexibleBody, MAX_MESSAGE_BYTES } from "../worker/lib/context";
import { pushoverCompat, v1 } from "../worker/routes/v1";

/** A route that echoes what flexibleBody parsed, with the Worker's error format. */
const echo = new Hono<AppEnv>()
  .onError((err, c) => c.json({ error: err.message }, err instanceof HTTPException ? err.status : 500))
  .post("/", async (c) => c.json(await flexibleBody(c)));

/** A body stream that never says how long it is, like a chunked upload. */
function chunked(bytes: number, chunk = 8192) {
  let sent = 0;
  let pulls = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls++;
      if (sent >= bytes) return controller.close();
      const n = Math.min(chunk, bytes - sent);
      sent += n;
      controller.enqueue(new Uint8Array(n).fill(97));
    },
  });
  return { stream, pulls: () => pulls };
}

describe("flexibleBody", () => {
  it("parses JSON, urlencoded and multipart bodies", async () => {
    const json = await echo.request("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "hi" }),
    });
    expect(await json.json()).toEqual({ message: "hi" });

    const form = await echo.request("/", { method: "POST", body: new URLSearchParams({ message: "hi", title: "t" }) });
    expect(await form.json()).toEqual({ message: "hi", title: "t" });

    const multipart = new FormData();
    multipart.set("message", "hi");
    multipart.set("attachment", new File([new Uint8Array(10)], "a.png", { type: "image/png" }));
    const mp = await echo.request("/", { method: "POST", body: multipart });
    expect(await mp.json()).toEqual({ message: "hi" });
  });

  it("refuses an oversized body from its Content-Length without reading it", async () => {
    const res = await echo.request("/", {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": String(MAX_MESSAGE_BYTES + 1) },
      body: "{}",
    });
    expect(res.status).toBe(413);
  });

  it("stops reading a body with no length as soon as it passes the limit", async () => {
    const big = chunked(10 * MAX_MESSAGE_BYTES);
    const res = await echo.request(
      new Request("http://x/", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: big.stream,
        duplex: "half",
      } as RequestInit),
    );
    expect(res.status).toBe(413);
    // 64 KB in 8 KB chunks: it gives up after about 9 chunks, not all 80.
    expect(big.pulls()).toBeLessThan(15);
  });
});

describe("content types", () => {
  it("keeps a stray percent sign in a urlencoded body", async () => {
    const res = await echo.request("/", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded; charset=ISO-8859-1" },
      body: "message=/dev/sda1 is at 94% full",
    });
    expect(await res.json()).toEqual({ message: "/dev/sda1 is at 94% full" });
  });

  it("treats an empty body as no fields, even when it claims to be JSON", async () => {
    const res = await echo.request("/", { method: "POST", headers: { "content-type": "application/json" } });
    expect(await res.json()).toEqual({});
  });

  it("doesn't grant the multipart allowance to a JSON body that mentions multipart", async () => {
    const res = await echo.request("/", {
      method: "POST",
      headers: { "content-type": 'application/json; note="multipart/"' },
      body: JSON.stringify({ message: "x".repeat(MAX_MESSAGE_BYTES) }),
    });
    expect(res.status).toBe(413);
  });

  it("matches media types case-insensitively and keeps the boundary intact", async () => {
    const form = new FormData();
    form.set("message", "hi");
    const req = new Request("http://x/", { method: "POST", body: form });
    const type = req.headers.get("content-type")!.replace("multipart/form-data", "Multipart/Form-Data");
    const res = await echo.request("/", { method: "POST", headers: { "content-type": type }, body: await req.arrayBuffer() });
    expect(await res.json()).toEqual({ message: "hi" });
  });
});

describe("Pushover endpoint", () => {
  it("accepts a message carrying a large base64 attachment, which it ignores", async () => {
    const db = { prepare: () => ({ bind: () => ({ first: async () => null }) }) };
    const res = await pushoverCompat.request(
      "/messages.json",
      { method: "POST", body: new URLSearchParams({ token: "abc", message: "hi", attachment_base64: "A".repeat(200_000) }) },
      { DB: db } as unknown as Env,
    );
    // Past the size limit and parsed: the fake database knows no keys.
    expect(res.status).toBe(401);
    expect(((await res.json()) as { errors: string[] }).errors[0]).toBe("Invalid API key");
  });

  it("refuses a large body made of many small fields", async () => {
    const res = await pushoverCompat.request(
      "/messages.json",
      { method: "POST", body: "a=1&".repeat(50_000), headers: { "content-type": "application/x-www-form-urlencoded" } },
      {} as Env,
    );
    expect(res.status).toBe(413);
  });

  it("refuses a large body of many fields whatever content type it claims", async () => {
    for (const type of ["text/plain", "", "application/octet-stream"]) {
      const res = await pushoverCompat.request(
        "/messages.json",
        { method: "POST", body: "a=1&".repeat(50_000), headers: type ? { "content-type": type } : {} },
        {} as Env,
      );
      expect(res.status).toBe(413);
    }
  });

  it("counts multipart parts without trusting the boundary parameter", async () => {
    const form = new FormData();
    for (let i = 0; i < 3000; i++) form.append(`f${i}`, "x".repeat(20));
    const req = new Request("http://x/", { method: "POST", body: form });
    const type = req.headers.get("content-type")!.replace("; boundary=", "; xboundary=FAKE; boundary=");
    const res = await pushoverCompat.request(
      "/messages.json",
      { method: "POST", body: await req.arrayBuffer(), headers: { "content-type": type } },
      {} as Env,
    );
    expect(res.status).toBe(413);
  });

  it("refuses a large multipart body made of many small parts", async () => {
    const form = new FormData();
    for (let i = 0; i < 3000; i++) form.append(`f${i}`, "x".repeat(20));
    const res = await pushoverCompat.request("/messages.json", { method: "POST", body: form }, {} as Env);
    expect(res.status).toBe(413);
  });

  it("reads the token from the form body when cancelling a receipt", async () => {
    const looked: unknown[] = [];
    const db = { prepare: () => ({ bind: (...args: unknown[]) => (looked.push(...args), { first: async () => null }) }) };
    const res = await pushoverCompat.request(
      "/receipts/abc/cancel.json",
      { method: "POST", body: new URLSearchParams({ token: "key" }) },
      { DB: db } as unknown as Env,
    );
    expect(res.status).toBe(401);
    expect(((await res.json()) as { errors: string[] }).errors[0]).toBe("Invalid API key");
    expect(looked).toHaveLength(1);
  });
});

describe("API key in the query string", () => {
  const env = {} as Env;

  it("is refused on the send endpoint, with a hint", async () => {
    const res = await v1.request(
      "/messages?token=abc",
      { method: "POST", body: new URLSearchParams({ message: "hi" }) },
      env,
    );
    expect(res.status).toBe(401);
    expect(await res.text()).toMatch(/Authorization header, not the URL/);
  });

  it("is refused on the Pushover send endpoint", async () => {
    const res = await pushoverCompat.request(
      "/messages.json?token=abc",
      { method: "POST", body: new URLSearchParams({ message: "hi" }) },
      env,
    );
    expect(res.status).toBe(401);
    expect(((await res.json()) as { status: number }).status).toBe(0);
  });

  it("is still looked up on the Pushover GET endpoints", async () => {
    const looked: unknown[] = [];
    const db = {
      prepare: () => ({
        bind: (...args: unknown[]) => {
          looked.push(...args);
          return { first: async () => null };
        },
      }),
    };
    const res = await pushoverCompat.request("/sounds.json?token=abc", {}, { DB: db } as unknown as Env);
    // The fake database knows no keys, so it's "Invalid API key" rather than "key required".
    expect(res.status).toBe(401);
    expect(((await res.json()) as { errors: string[] }).errors[0]).toBe("Invalid API key");
    expect(looked).toHaveLength(1);
  });
});
