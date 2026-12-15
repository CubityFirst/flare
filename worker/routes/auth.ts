import { Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { html } from "hono/html";
import { type AppEnv, type Ctx, readBodyLimited, type UserRow } from "../lib/context";
import { b64urlEncode, randomBytes, randomId, sha256Hex, signValue, utf8, verifySignedValue } from "../lib/encoding";
import {
  endSessionUrl,
  finishLogin,
  hasAccessClaim,
  type LoginFlow,
  type OidcIdentity,
  oidcConfigured,
  startLogin,
} from "../lib/oidc";
import { allowTokenExchange } from "../lib/limits";
import { createMobileSession, createSession, destroySession } from "../lib/session";

const FLOW_COOKIE = "flare_oidc";

/** The OIDC flow, plus the Android app's PKCE challenge when the app started the sign-in. */
type FlowCookie = LoginFlow & { mobile?: string };

export const auth = new Hono<AppEnv>();

function safeReturnTo(value: string | undefined | null) {
  // Only allow same-origin relative paths.
  return value && value.startsWith("/") && !value.startsWith("//") && !value.startsWith("/\\") ? value : "/";
}

/**
 * Users signed in with the temporary admin password before OIDC existed. Their account is
 * adopted by the first OIDC sign-in from a provider admin with the same verified email, so
 * apps, keys, groups and devices carry over. From then on the account is keyed on `sub`.
 */
const BOOTSTRAP_ISS = "bootstrap";

/**
 * Creates or updates the user for a verified identity, keyed on (iss, sub).
 * The role mirrors the provider's `roles` claim on every sign-in, so admin rights are
 * granted and revoked at the provider. Admins are approved automatically, as are users with
 * the configured access claim; everyone else starts as `pending` until an admin approves.
 */
export async function upsertUser(env: Env, id: OidcIdentity): Promise<UserRow> {
  const now = Date.now();
  const role = id.roles.includes("admin") ? "admin" : "user";
  const autoApprove = role === "admin" || hasAccessClaim(env, id.claims);

  let existing = await env.DB.prepare("SELECT * FROM users WHERE oidc_iss = ? AND oidc_sub = ?")
    .bind(id.iss, id.sub)
    .first<UserRow>();

  if (!existing && role === "admin" && id.email && id.emailVerified) {
    const placeholder = await env.DB.prepare(
      "SELECT * FROM users WHERE oidc_iss = ? AND email = ? COLLATE NOCASE LIMIT 1",
    )
      .bind(BOOTSTRAP_ISS, id.email)
      .first<UserRow>();
    if (placeholder) {
      await env.DB.prepare("UPDATE users SET oidc_iss = ?, oidc_sub = ? WHERE id = ?")
        .bind(id.iss, id.sub, placeholder.id)
        .run();
      existing = { ...placeholder, oidc_iss: id.iss, oidc_sub: id.sub };
    }
  }

  if (existing) {
    const status = existing.status === "pending" && autoApprove ? "active" : existing.status;
    await env.DB.prepare(
      "UPDATE users SET email = ?, email_verified = ?, name = ?, picture = ?, role = ?, status = ?, last_login_at = ? WHERE id = ?",
    )
      .bind(id.email, Number(id.emailVerified), id.name, id.picture, role, status, now, existing.id)
      .run();
    return { ...existing, email: id.email, name: id.name, picture: id.picture, role, status, last_login_at: now };
  }

  const user: UserRow = {
    id: randomId(),
    oidc_iss: id.iss,
    oidc_sub: id.sub,
    email: id.email,
    name: id.name,
    picture: id.picture,
    role,
    status: autoApprove ? "active" : "pending",
    created_at: now,
    last_login_at: now,
  };
  await env.DB.prepare(
    `INSERT INTO users (id, oidc_iss, oidc_sub, email, email_verified, name, picture, role, status, created_at, last_login_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(user.id, user.oidc_iss, user.oidc_sub, user.email, Number(id.emailVerified), user.name, user.picture, user.role, user.status, now, now)
    .run();
  return user;
}

function errorPage(c: Ctx, message: string, status: 400 | 403 | 500 | 503 = 400) {
  return c.html(
    html`<!doctype html><meta name="viewport" content="width=device-width" /><title>Sign-in error</title>
      <body style="font-family:system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem">
        <h1>Sign-in failed</h1>
        <p>${message}</p>
        <p><a href="/">Back to Flare</a></p>
      </body>`,
    status,
  );
}

// ---------------------------------------------------------------------------
// Android app sign-in. The app opens /auth/login?mobile=<PKCE challenge> in a browser tab,
// the usual OIDC flow runs against Flare's registered callback, and the callback hands a
// one-time code back to the app. The app then trades the code plus its PKCE verifier for a
// bearer session at /auth/mobile/token.
//
// The hand-off is an Android App Link, https://<domain>/auth/app?code=…, which Android only
// opens in an app whose signing certificate this domain lists in /.well-known/assetlinks.json.
// So another app can't receive the code by claiming the link, as it could with a custom
// scheme. Only local development (an http:// APP_URL, where App Links can't work) still uses
// flare://auth.

const MOBILE_CODE_TTL = 5 * 60 * 1000;
const challengeRe = /^[A-Za-z0-9_-]{43}$/;

function mobileChallenge(value: string | undefined | null): string | null {
  return value && challengeRe.test(value) ? value : null;
}

const codeRe = /^[A-Za-z0-9_-]{43}$/;

/** Where the browser hands a finished sign-in back to the app. */
export function mobileRedirect(env: Env): string {
  return env.APP_URL.startsWith("https://") ? new URL("/auth/app", env.APP_URL).href : "flare://auth";
}

/** A page with one button that opens the app. The code is in the URL, so nothing else may load. */
function returnToAppPage(c: Ctx, target: string, opts: { auto: boolean }) {
  c.header("Cache-Control", "no-store");
  c.header("Referrer-Policy", "no-referrer");
  return c.html(
    html`<!doctype html><meta name="viewport" content="width=device-width" /><title>Back to Flare</title>
      <body style="font-family:system-ui;max-width:24rem;margin:4rem auto;padding:0 1rem;text-align:center">
        <h1 style="font-size:1.25rem">Signed in</h1>
        <p><a id="go" href="${target}" style="display:inline-block;padding:.75rem 1.25rem;border-radius:.5rem;background:#111;color:#fff;text-decoration:none">Return to the Flare app</a></p>
        ${opts.auto
          ? html`<script>location.replace(document.getElementById("go").href);</script>`
          : html`<p style="color:#666;font-size:.9rem">If the button doesn't open the app, this copy of the app can't take sign-ins from this server. Install a current release of Flare, then sign in again.</p>`}
      </body>`,
  );
}

async function mobileHandoff(c: Ctx, userId: string, challenge: string, idToken: string | null) {
  const code = b64urlEncode(randomBytes(32));
  await c.env.DB.prepare("INSERT INTO mobile_codes (id, user_id, challenge, id_token, expires_at) VALUES (?, ?, ?, ?, ?)")
    .bind(await sha256Hex(code), userId, challenge, idToken, Date.now() + MOBILE_CODE_TTL)
    .run();
  const target = `${mobileRedirect(c.env)}?code=${code}`;
  if (target.startsWith("https://")) {
    // The sign-in form's submit started this chain of redirects, and Chrome hands an App Link
    // reached that way to the app. If it doesn't, /auth/app sends the tab on to a button.
    c.header("Cache-Control", "no-store");
    return c.redirect(target, 302);
  }
  // A page rather than a redirect: browsers may refuse to open an app from a redirect, but a
  // tap on the button always works.
  return returnToAppPage(c, target, { auto: true });
}

/**
 * The App Link. Android normally opens it in the app, so the Worker only sees it when that
 * didn't happen. The button can't be on this page: Chrome keeps a link in the tab when it goes
 * to a page the same apps handle as the current one, so a link from here back to /auth/app
 * would just reload it. From /auth/return, which the app doesn't handle, a tap opens the app.
 */
auth.get("/app", (c) => {
  const code = c.req.query("code") ?? "";
  if (!codeRe.test(code)) return errorPage(c, "This sign-in link is incomplete. Please sign in again from the app.");
  c.header("Cache-Control", "no-store");
  c.header("Referrer-Policy", "no-referrer");
  return c.redirect(`/auth/return?code=${code}`, 302);
});

auth.get("/return", (c) => {
  const code = c.req.query("code") ?? "";
  if (!codeRe.test(code)) return errorPage(c, "This sign-in link is incomplete. Please sign in again from the app.");
  return returnToAppPage(c, `${mobileRedirect(c.env)}?code=${code}`, { auto: false });
});

const b64urlSha256 = async (s: string) => b64urlEncode(await crypto.subtle.digest("SHA-256", utf8(s)));

/** Trades a one-time code from the browser for the app's bearer session token. */
auth.post("/mobile/token", async (c) => {
  // Codes are random 256-bit values, but there's no reason to let anyone try many.
  if (!(await allowTokenExchange(c.env, c.req.header("cf-connecting-ip") ?? "unknown"))) {
    return c.json({ error: "Too many requests, try again in a minute" }, 429);
  }
  // A code and a verifier are well under 1 KB; don't read more from an unauthenticated caller.
  const raw = new TextDecoder().decode(await readBodyLimited(c, 4096));
  const body = (() => {
    try {
      return JSON.parse(raw) as { code?: unknown; verifier?: unknown } | null;
    } catch {
      return null;
    }
  })();
  const code = typeof body?.code === "string" ? body.code : "";
  const verifier = typeof body?.verifier === "string" ? body.verifier : "";
  if (!code || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return c.json({ error: "Invalid request" }, 400);

  // Single use: the row is deleted whether or not the verifier matches.
  const row = await c.env.DB.prepare("DELETE FROM mobile_codes WHERE id = ? RETURNING user_id, challenge, id_token, expires_at")
    .bind(await sha256Hex(code))
    .first<{ user_id: string; challenge: string; id_token: string | null; expires_at: number }>();
  if (!row || row.expires_at < Date.now() || (await b64urlSha256(verifier)) !== row.challenge) {
    return c.json({ error: "This sign-in link is invalid or has expired" }, 400);
  }
  const user = await c.env.DB.prepare("SELECT status FROM users WHERE id = ?").bind(row.user_id).first<{ status: string }>();
  if (!user || user.status === "disabled") return c.json({ error: "Your account has been disabled" }, 403);
  return c.json({ token: await createMobileSession(c, row.user_id, row.id_token) });
});

auth.get("/login", async (c) => {
  const returnTo = safeReturnTo(c.req.query("returnTo"));
  const mobile = mobileChallenge(c.req.query("mobile"));
  if (!oidcConfigured(c.env)) {
    if (devAuthAllowed(c)) {
      const params = new URLSearchParams({ returnTo, ...(mobile && { mobile }) });
      return c.redirect(`/auth/dev-login?${params}`);
    }
    return errorPage(c, "Sign-in isn't configured.", 503);
  }
  let login: Awaited<ReturnType<typeof startLogin>>;
  try {
    login = await startLogin(c.env, returnTo);
  } catch (e) {
    console.error("OIDC discovery failed", e);
    return errorPage(c, "Couldn't reach the identity provider.", 503);
  }
  const flow: FlowCookie = { ...login.flow, ...(mobile && { mobile }) };
  setCookie(c, FLOW_COOKIE, await signValue(JSON.stringify(flow), c.env.SESSION_SECRET), {
    httpOnly: true,
    secure: new URL(c.req.url).protocol === "https:",
    sameSite: "Lax",
    path: "/auth",
    maxAge: 600,
  });
  return c.redirect(login.url);
});

auth.get("/callback", async (c) => {
  const cookie = getCookie(c, FLOW_COOKIE);
  deleteCookie(c, FLOW_COOKIE, { path: "/auth" });
  const error = c.req.query("error");
  if (error) return errorPage(c, `The identity provider returned: ${c.req.query("error_description") ?? error}`);

  const raw = cookie ? await verifySignedValue(cookie, c.env.SESSION_SECRET) : null;
  if (!raw) return errorPage(c, "Your sign-in session expired. Please try again.");
  const flow = JSON.parse(raw) as FlowCookie;

  let identity: OidcIdentity;
  try {
    identity = await finishLogin(c.env, new URL(c.req.url), flow);
  } catch (e) {
    console.error("OIDC callback failed", e);
    return errorPage(c, "Couldn't verify your sign-in with the identity provider.", 500);
  }
  // No email or name in logs; sub is the stable ID.
  const { sub, aud, amr, auth_time, sid, roles } = identity.claims;
  console.log("OIDC sign-in verified", { sub, aud, roles, amr, auth_time, sid });

  const user = await upsertUser(c.env, identity);
  if (user.status === "disabled") return errorPage(c, "Your account has been disabled.", 403);
  if (flow.mobile) return mobileHandoff(c, user.id, flow.mobile, identity.idToken);
  await createSession(c, user.id, identity.idToken);
  return c.redirect(safeReturnTo(flow.returnTo));
});

/** Ends the Flare session, then returns the provider's end-session URL for the browser. */
auth.post("/logout", async (c) => {
  const idToken = await destroySession(c);
  let redirect: string | null = null;
  if (oidcConfigured(c.env)) {
    redirect = await endSessionUrl(c.env, idToken).catch((e) => {
      console.error("OIDC end-session URL failed", e);
      return null;
    });
  }
  return c.json({ ok: true, redirect });
});

// ---------------------------------------------------------------------------
// Development sign-in. Only when DEV_AUTH=true AND the request is to localhost,
// so a misconfigured production deploy still can't use it.

function devAuthAllowed(c: Ctx) {
  const host = new URL(c.req.url).hostname;
  return c.env.DEV_AUTH === "true" && (host === "localhost" || host === "127.0.0.1" || host === "[::1]");
}

auth.get("/dev-login", (c) => {
  if (!devAuthAllowed(c)) return c.notFound();
  const returnTo = safeReturnTo(c.req.query("returnTo"));
  const mobile = mobileChallenge(c.req.query("mobile")) ?? "";
  return c.html(
    html`<!doctype html><meta name="viewport" content="width=device-width" /><title>Dev sign-in</title>
      <body style="font-family:system-ui;max-width:24rem;margin:4rem auto;padding:0 1rem">
        <h1>Dev sign-in</h1>
        <p style="color:#666">Local development only. This simulates an OIDC login.</p>
        <form method="post" style="display:grid;gap:.75rem">
          <input type="hidden" name="returnTo" value="${returnTo}" />
          <input type="hidden" name="mobile" value="${mobile}" />
          <label>Email <input name="email" type="email" required value="dev@example.com" style="width:100%" /></label>
          <label>Name <input name="name" value="Dev User" style="width:100%" /></label>
          <label><input type="checkbox" name="admin" checked /> Admin</label>
          <button type="submit">Sign in</button>
        </form>
      </body>`,
  );
});

auth.post("/dev-login", async (c) => {
  if (!devAuthAllowed(c)) return c.notFound();
  const form = await c.req.parseBody();
  const email = String(form.email ?? "").trim().toLowerCase();
  if (!email) return errorPage(c, "Email required");
  const user = await upsertUser(c.env, {
    iss: "dev",
    sub: email,
    email,
    emailVerified: true,
    name: String(form.name ?? "") || null,
    picture: null,
    roles: form.admin ? ["admin"] : [],
    claims: {},
    idToken: null,
  });
  await c.env.DB.prepare("UPDATE users SET status = 'active' WHERE id = ?").bind(user.id).run();
  const mobile = mobileChallenge(String(form.mobile ?? ""));
  if (mobile) return mobileHandoff(c, user.id, mobile, null);
  await createSession(c, user.id);
  return c.redirect(safeReturnTo(String(form.returnTo ?? "/")));
});
