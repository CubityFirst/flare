import { b64urlEncode, utf8 } from "./encoding";
import { fetchWithRetry, sleep } from "./retry";

/**
 * Firebase Cloud Messaging (HTTP v1) for the Android app.
 *
 * Authenticates with a Google service account (the FCM_SERVICE_ACCOUNT secret holds its JSON
 * key): a self-signed RS256 JWT is exchanged for an OAuth access token, cached per isolate
 * until shortly before it expires.
 *
 * Messages are data-only, so the app's own messaging service builds every notification and
 * can play urgent alerts on the alarm stream.
 */

interface ServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
  token_uri?: string;
}

export interface FcmResult {
  ok: boolean;
  /** The token is no longer valid (app uninstalled, data cleared); delete the device. */
  gone?: boolean;
  error?: string;
}

const SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
/** FCM's limit is 4096 bytes for the whole data payload. */
const MAX_DATA_BYTES = 3800;

function serviceAccount(env: Env): ServiceAccount | null {
  const raw = (env as Env & { FCM_SERVICE_ACCOUNT?: string }).FCM_SERVICE_ACCOUNT;
  if (!raw) return null;
  try {
    const sa = JSON.parse(raw) as ServiceAccount;
    return sa.project_id && sa.client_email && sa.private_key ? sa : null;
  } catch {
    return null;
  }
}

export const fcmConfigured = (env: Env) => serviceAccount(env) !== null;

let cachedToken: { key: string; token: string; expiresAt: number } | null = null;
/** The token request under way, which every device being sent to waits for. */
let pendingToken: { key: string; promise: Promise<string>; until: number } | null = null;
const TOKEN_REQUEST_MS = 10_000;

/** For tests. */
export function clearFcmCache() {
  cachedToken = null;
  pendingToken = null;
}

async function importKey(pem: string) {
  const der = atob(pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""));
  const bytes = Uint8Array.from(der, (ch) => ch.charCodeAt(0));
  return crypto.subtle.importKey("pkcs8", bytes, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
}

async function accessToken(sa: ServiceAccount, deadline = Infinity): Promise<string> {
  const key = `${sa.client_email}|${sa.private_key.length}`;
  if (cachedToken && cachedToken.key === key && cachedToken.expiresAt - 60_000 > Date.now()) return cachedToken.token;

  if (!pendingToken || pendingToken.key !== key || pendingToken.until <= Date.now()) {
    const until = Date.now() + TOKEN_REQUEST_MS;
    const promise = requestToken(sa, key, until).finally(() => {
      if (pendingToken?.promise === promise) pendingToken = null;
    });
    pendingToken = { key, promise, until };
  }
  // The request may belong to another invocation in this isolate. If that one is ended early its
  // promise never settles, so don't wait for it past the time the request itself is allowed.
  return Promise.race([
    pendingToken.promise,
    sleep(Math.min(pendingToken.until + 500, deadline) - Date.now()).then(() => {
      throw new Error("FCM auth failed: no answer in time");
    }),
  ]);
}

async function requestToken(sa: ServiceAccount, key: string, deadline: number): Promise<string> {
  const tokenUri = sa.token_uri || "https://oauth2.googleapis.com/token";
  const now = Math.floor(Date.now() / 1000);
  const header = b64urlEncode(utf8(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const claims = b64urlEncode(
    utf8(JSON.stringify({ iss: sa.client_email, scope: SCOPE, aud: tokenUri, iat: now, exp: now + 3600 })),
  );
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", await importKey(sa.private_key), utf8(`${header}.${claims}`));
  const assertion = `${header}.${claims}.${b64urlEncode(signature)}`;

  const { res, error } = await fetchWithRetry(
    tokenUri,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
    },
    deadline,
  );
  if (!res) throw new Error(`FCM auth failed: ${error}`);
  const body = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string };
  if (!res.ok || !body.access_token) throw new Error(`FCM auth failed (${res.status}): ${body.error ?? "no token"}`);
  cachedToken = { key, token: body.access_token, expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000 };
  return body.access_token;
}

/**
 * Cuts `s` to about 80% of its length plus an ellipsis, without splitting a surrogate pair.
 * Always returns something strictly shorter, and "" once `s` is too short to cut.
 */
function shrink(s: string): string {
  if (s.length <= 5) return "";
  let end = Math.floor(s.length * 0.8);
  const last = s.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return `${s.slice(0, end)}…`;
}

/**
 * Serialises `payload` as JSON of at most `maxBytes` UTF-8 bytes (FCM's data limit by default).
 * Limits are in bytes, not characters, so multi-byte text (CJK, emoji) is handled. The message
 * text matters most: the body is shortened first, but if a long link would leave no body at
 * all, the link is dropped instead. The title is shortened last.
 */
export function fitPayload<T extends { body: string; title?: string; url?: string | null }>(
  payload: T,
  maxBytes = MAX_DATA_BYTES,
): string {
  const tooBig = (p: T) => utf8(JSON.stringify(p)).byteLength > maxBytes;
  const fitBody = (p: T) => {
    while (tooBig(p) && p.body.length > 0) p = { ...p, body: shrink(p.body) };
    return p;
  };
  let p = fitBody(payload);
  if (p.url && (tooBig(p) || p.body !== payload.body)) {
    const withoutUrl = fitBody({ ...payload, url: null });
    if (tooBig(p) || (p.body === "" && withoutUrl.body !== "")) p = withoutUrl;
  }
  while (tooBig(p) && p.title) p = { ...p, title: shrink(p.title) };
  return JSON.stringify(p);
}

/**
 * Sends one data message. `payload` is the same JSON the web push service worker receives;
 * the app reads it from the `flare` data field.
 */
export async function sendFcm<T extends { body: string }>(
  env: Env,
  token: string,
  payload: T,
  opts: { ttl?: number; highPriority: boolean; collapseKey?: string; deadline?: number },
): Promise<FcmResult> {
  const sa = serviceAccount(env);
  if (!sa) return { ok: false, error: "FCM isn't configured" };
  const body = JSON.stringify({
    message: {
      token,
      data: { flare: fitPayload(payload) },
      android: {
        priority: opts.highPriority ? "HIGH" : "NORMAL",
        ...(opts.ttl !== undefined && { ttl: `${Math.max(0, Math.floor(opts.ttl))}s` }),
        ...(opts.collapseKey && { collapse_key: opts.collapseKey }),
      },
    },
  });
  const send = async () => {
    const auth = await accessToken(sa, opts.deadline);
    const r = await fetchWithRetry(
      `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(sa.project_id)}/messages:send`,
      { method: "POST", headers: { authorization: `Bearer ${auth}`, "content-type": "application/json" }, body },
      opts.deadline,
    );
    // Refused, so forget the token, unless another device has already replaced it.
    if (r.res?.status === 401 && cachedToken?.token === auth) cachedToken = null;
    return r;
  };

  let sent: Awaited<ReturnType<typeof send>>;
  try {
    sent = await send();
    if (sent.res?.status === 401) {
      await sent.res.body?.cancel().catch(() => {});
      sent = await send();
    }
  } catch (e) {
    return { ok: false, error: String(e instanceof Error ? e.message : e).slice(0, 200) };
  }
  const { res } = sent;
  if (!res) return { ok: false, gone: false, error: `FCM: ${sent.error}`.slice(0, 200) };
  if (res.ok) {
    await res.body?.cancel().catch(() => {});
    return { ok: true };
  }

  const err = (await res.json().catch(() => ({}))) as {
    error?: { status?: string; message?: string; details?: { errorCode?: string }[] };
  };
  const code = err.error?.details?.find((d) => d.errorCode)?.errorCode ?? err.error?.status ?? String(res.status);
  // UNREGISTERED: the app was uninstalled or its token rotated. A malformed token is just as dead.
  const gone = code === "UNREGISTERED" || (res.status === 400 && /registration token/i.test(err.error?.message ?? ""));
  return { ok: false, gone, error: `FCM ${res.status} ${code}`.slice(0, 200) };
}
