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

/**
 * Admin rights come from the provider's `roles` claim, which Flare only sees at sign-in, and
 * the provider has no refresh tokens to re-check it with later. So the stored `admin` role only
 * counts for this long after the user's last sign-in; after that they act as a normal user until
 * they sign in again, which re-reads the claim. This bounds how long a role removed at the
 * provider keeps working, including through the user's API keys and long-lived app session.
 */
export const ADMIN_FRESH_FOR = 30 * 24 * 3600 * 1000;

/** `user` with the role they can act with now (see ADMIN_FRESH_FOR). */
export function withEffectiveRole<T extends Pick<UserRow, "role" | "last_login_at">>(user: T, now = Date.now()): T {
  if (user.role !== "admin" || (user.last_login_at ?? 0) > now - ADMIN_FRESH_FOR) return user;
  return { ...user, role: "user" };
}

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

/** Parses a multipart body that has already been read. */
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

/** Most fields a large (attachment-carrying) body may have. */
const MAX_LARGE_BODY_FIELDS = 1000;

/**
 * Whether `body` contains more than `max` matches, counting the positions where `at(i)` is
 * true. Stops at the first match past `max`, so it's a single pass at most.
 */
function moreThan(body: Uint8Array, max: number, at: (i: number) => boolean): boolean {
  let n = 0;
  for (let i = 0; i < body.length; i++) if (at(i) && ++n > max) return true;
  return false;
}

/**
 * A body past the normal message size is only there to carry an attachment, which is one big
 * field. Refuse large bodies made of many small fields: parsing those into objects costs far
 * more memory than their size, and this runs before the API key is checked. `format` is how
 * the body will actually be parsed, not what the client claimed.
 */
function assertFewFields(format: "json" | "urlencoded" | "multipart", body: Uint8Array) {
  if (body.byteLength <= MAX_MESSAGE_BYTES) return;
  const tooMany =
    format === "multipart"
      ? // Every part after the first starts on a new line with "--" and the boundary, whatever
        // the boundary is, so counting "\n--" bounds the number of parts.
        moreThan(body, MAX_LARGE_BODY_FIELDS, (i) => body[i] === 0x0a && body[i + 1] === 0x2d && body[i + 2] === 0x2d)
      : format === "urlencoded"
        ? moreThan(body, MAX_LARGE_BODY_FIELDS, (i) => body[i] === 0x26) // &
        : // JSON: base64 has no commas or brackets, and a 4,096-character message only a few thousand.
          moreThan(body, MAX_LARGE_BODY_FIELDS * 10, (i) => body[i] === 0x2c || body[i] === 0x7b || body[i] === 0x5b);
  if (tooMany) fail(413, "Too many fields in a large request");
}

/** Accepts JSON, urlencoded or multipart bodies (for Pushover-style clients and curl -F). */
export async function flexibleBody(c: Ctx, max = MAX_MESSAGE_BYTES): Promise<Record<string, unknown>> {
  const type = mediaType(c);
  const body = await readBodyLimited(c, max);
  // An empty body is fine: the request may authenticate with a header (receipt cancellation).
  if (body.byteLength === 0) return {};
  const text = new TextDecoder().decode(body);

  if (type === "multipart/form-data") {
    assertFewFields("multipart", body);
    const form = await parseForm(c, body);
    const out: Record<string, unknown> = {};
    form.forEach((v, k) => {
      if (typeof v === "string") out[k] = v;
    });
    return out;
  }
  // JSON when declared, or when an undeclared body looks like it; urlencoded otherwise. Urlencoded
  // goes through URLSearchParams rather than the runtime's form parser, which in Workers rejects
  // non-UTF-8 charsets and drops a stray "%" ("94% full").
  const json = type === "application/json" || (type !== "application/x-www-form-urlencoded" && text.trim().startsWith("{"));
  assertFewFields(json ? "json" : "urlencoded", body);
  if (json) {
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      fail(400, "Invalid JSON body");
    }
  }
  return Object.fromEntries(new URLSearchParams(text));
}

export const now = () => Date.now();
