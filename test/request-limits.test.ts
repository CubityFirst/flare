import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { describe, expect, it, vi } from "vitest";
// The routes import the urgent-alert Durable Object, whose base class only exists in the Workers runtime.
vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));

import { type AppEnv, flexibleBody, MAX_FORM_BYTES } from "../worker/lib/context";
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
      headers: { "content-type": "application/json", "content-length": String(MAX_FORM_BYTES + 1) },
      body: "{}",
    });
    expect(res.status).toBe(413);
  });

  it("stops reading a body with no length as soon as it passes the limit", async () => {
    const big = chunked(10 * MAX_FORM_BYTES);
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
