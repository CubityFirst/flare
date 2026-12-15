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

export async function jsonBody(c: Ctx): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    fail(400, "Invalid JSON body");
  }
}

/** Message bodies are small: the longest field is a 4,096-character message. */
export const MAX_FORM_BYTES = 64 * 1024;
/** Multipart can carry a Pushover attachment (up to 5 MB there); Flare ignores it but must accept the request. */
export const MAX_MULTIPART_BYTES = 6 * 1024 * 1024;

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
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Parses a multipart or urlencoded body that has already been read. */
export function parseForm(body: Uint8Array<ArrayBuffer>, contentType: string): Promise<FormData> {
  return new Response(body, { headers: { "content-type": contentType } }).formData().catch(() => fail(400, "Invalid form body"));
}

/** Accepts JSON, urlencoded or multipart bodies (for Pushover-style clients and curl -F). */
export async function flexibleBody(c: Ctx): Promise<Record<string, unknown>> {
  const type = c.req.header("content-type") ?? "";
  const body = await readBodyLimited(c, type.includes("multipart/") ? MAX_MULTIPART_BYTES : MAX_FORM_BYTES);
  const text = () => new TextDecoder().decode(body);
  if (type.includes("application/json")) {
    try {
      return JSON.parse(text()) as Record<string, unknown>;
    } catch {
      fail(400, "Invalid JSON body");
    }
  }
  if (type.includes("form")) {
    const form = await parseForm(body, type);
    return Object.fromEntries([...form.entries()].filter(([, v]) => typeof v === "string"));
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
