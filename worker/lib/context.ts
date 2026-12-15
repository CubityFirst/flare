import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { z } from "zod";

export interface UserRow {
  id: string;
  oidc_iss: string;
  oidc_sub: string;
  email: string | null;
  name: string | null;
  picture: string | null;
  role: "user" | "admin";
  status: "pending" | "active" | "disabled";
  created_at: number;
  last_login_at: number | null;
}

export interface AppRow {
  id: string;
  user_id: string;
  name: string;
  description: string | null;
  default_sound: string | null;
  default_priority: number;
  created_at: number;
}

export type AppEnv = {
  Bindings: Env;
  Variables: {
    user: UserRow;
    /** Set when the request was authenticated with an API key. */
    app?: AppRow;
  };
};

export type Ctx = Context<AppEnv>;

export function fail(status: ContentfulStatusCode, message: string): never {
  throw new HTTPException(status, { message });
}

export function parse<T extends z.ZodType>(schema: T, data: unknown): z.infer<T> {
  const r = schema.safeParse(data);
  if (!r.success) {
    const issue = r.error.issues[0];
    const path = issue.path.length ? `${issue.path.join(".")}: ` : "";
    fail(400, `${path}${issue.message}`);
  }
  return r.data;
}

/** JSON bodies on the signed-in API (settings, sends from the web app) are small. */
export const MAX_JSON_BYTES = 256 * 1024;
/** Flare's own send API: the longest field is a 4,096-character message, and there are no attachments. */
export const MAX_MESSAGE_BYTES = 64 * 1024;
/**
 * The Pushover endpoint: clients may attach an image, as a multipart file or base64 in a form
 * field (up to 5 MB at Pushover). Flare ignores it, but must still accept the message.
 */
export const MAX_PUSHOVER_BYTES = 8 * 1024 * 1024;

/**
 * Reads the whole request body, refusing with 413 once it passes `max` bytes: up front from
 * Content-Length when it's sent, and otherwise while streaming, so an oversized body is never
 * buffered in full.
 */
export async function readBodyLimited(c: Ctx, max: number): Promise<Uint8Array<ArrayBuffer>> {
  const tooLarge = () => fail(413, `Request body too large (limit ${max} bytes)`);
  const declared = Number(c.req.header("content-length"));
  if (Number.isFinite(declared) && declared > max) tooLarge();
  const stream = c.req.raw.body;
  if (!stream) return new Uint8Array(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      tooLarge();
    }
    chunks.push(value);
  }
  if (chunks.length === 1 && chunks[0].byteOffset === 0 && chunks[0].byteLength === chunks[0].buffer.byteLength) {
    return chunks[0] as Uint8Array<ArrayBuffer>;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** The request's media type, lowercased and without parameters ("multipart/form-data"). */
export function mediaType(c: Ctx): string {
  return (c.req.header("content-type") ?? "").split(";")[0].trim().toLowerCase();
}

/** Parses a multipart or urlencoded body that has already been read. */
export function parseForm(c: Ctx, body: Uint8Array<ArrayBuffer>): Promise<FormData> {
  // Lowercase the media type for the parser, but keep the parameters: the boundary is case-sensitive.
  const contentType = (c.req.header("content-type") ?? "").replace(/^[^;]*/, mediaType(c));
  return new Response(body, { headers: { "content-type": contentType } }).formData().catch(() => fail(400, "Invalid form body"));
}

export async function jsonBody(c: Ctx): Promise<unknown> {
  const text = new TextDecoder().decode(await readBodyLimited(c, MAX_JSON_BYTES));
  try {
    return JSON.parse(text);
  } catch {
    fail(400, "Invalid JSON body");
  }
}

/** How many times any of `bytes` occurs in `body`. */
function countBytes(body: Uint8Array, ...bytes: number[]): number {
  let n = 0;
  for (const b of body) if (bytes.includes(b)) n++;
  return n;
}

/** How many times `needle` occurs in `body`. */
function countSequence(body: Uint8Array, needle: Uint8Array): number {
  if (!needle.length) return 0;
  let n = 0;
  for (let i = body.indexOf(needle[0]); i !== -1 && i <= body.length - needle.length; i = body.indexOf(needle[0], i + 1)) {
    let match = true;
    for (let j = 1; j < needle.length && match; j++) match = body[i + j] === needle[j];
    if (match) n++;
  }
  return n;
}

/**
 * A body past the normal message size is only there to carry an attachment, which is one big
 * field. Refuse large bodies made of many small fields instead: parsing those into objects
 * costs far more memory than their size, and this runs before the API key is checked.
 */
function assertFewFields(c: Ctx, type: string, body: Uint8Array) {
  if (body.byteLength <= MAX_MESSAGE_BYTES) return;
  let fields: number;
  if (type === "multipart/form-data") {
    const boundary = /boundary="?([^";]+)"?/i.exec(c.req.header("content-type") ?? "")?.[1] ?? "";
    fields = countSequence(body, new TextEncoder().encode(`--${boundary}`));
  } else if (type === "application/x-www-form-urlencoded") {
    fields = countBytes(body, 0x26); // &
  } else {
    // JSON: commas and brackets. Base64 contains none, and a 4,096-character message only a few thousand.
    fields = countBytes(body, 0x2c, 0x7b, 0x5b) / 10;
  }
  if (fields > 1000) fail(413, "Too many fields in a large request");
}

/** Accepts JSON, urlencoded or multipart bodies (for Pushover-style clients and curl -F). */
export async function flexibleBody(c: Ctx, max = MAX_MESSAGE_BYTES): Promise<Record<string, unknown>> {
  const type = mediaType(c);
  const body = await readBodyLimited(c, max);
  assertFewFields(c, type, body);
  const text = () => new TextDecoder().decode(body);
  if (type === "application/json") {
    try {
      return JSON.parse(text()) as Record<string, unknown>;
    } catch {
      fail(400, "Invalid JSON body");
    }
  }
  if (type === "application/x-www-form-urlencoded" || type === "multipart/form-data") {
    const form = await parseForm(c, body);
    const out: Record<string, unknown> = {};
    form.forEach((v, k) => {
      if (typeof v === "string") out[k] = v;
    });
    return out;
  }
  // No usable content type: accept a JSON object or urlencoded text.
  const raw = text();
  if (raw.trim().startsWith("{")) {
    try {
      return JSON.parse(raw);
    } catch {
      fail(400, "Invalid JSON body");
    }
  }
  return Object.fromEntries(new URLSearchParams(raw));
}

export const now = () => Date.now();
