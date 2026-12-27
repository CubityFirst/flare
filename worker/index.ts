import { Hono, type MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { matchedRoutes } from "hono/route";
import type { AppEnv } from "./lib/context";
import { api, INVITE_TTL } from "./routes/api";
import { MOBILE_MAX_AGE, WEB_MAX_AGE } from "./lib/session";
import { auth } from "./routes/auth";
import { pushoverCompat, v1 } from "./routes/v1";
import { wellKnown } from "./routes/well-known";

export { UrgentAlert } from "./durable/urgent";

const app = new Hono<AppEnv>();

app.onError((err, c) => {
  if (err instanceof HTTPException) return c.json({ error: err.message }, err.status);
  console.error(err);
  return c.json({ error: "Internal error" }, 500);
});

app.notFound((c) => c.json({ error: "Not found" }, 404));

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];

/**
 * Answers 404 or 405 for paths and methods that don't exist, before the routes below ask who is
 * calling: a 401 for a mistyped address sends people looking for a problem with their key. It
 * goes by the route list alone, which is public, and never by whether a given item exists.
 */
const unknownRoutes: MiddlewareHandler<AppEnv> = async (c, next) => {
  // "ALL" is middleware, which also matches paths nothing handles.
  if (matchedRoutes(c).some((r) => r.method !== "ALL")) return next();
  const allowed = METHODS.filter((m) => app.router.match(m, c.req.path)[0].some(([[, route]]) => route.method !== "ALL"));
  const [status, message] = allowed.length ? ([405, "Method not allowed"] as const) : ([404, "Not found"] as const);
  if (allowed.length) c.header("Allow", allowed.join(", "));
  // Pushover's clients expect its error format.
  if (c.req.path.startsWith("/1/")) return c.json({ status: 0, errors: [message], request: crypto.randomUUID() }, status);
  return c.json({ error: message }, status);
};
app.use("/api/*", unknownRoutes);
app.use("/1/*", unknownRoutes);

// API-key routes are mounted before the session API so its auth middleware doesn't apply.
app.route("/api/v1", v1);
app.route("/api", api);
app.route("/auth", auth);
app.route("/1", pushoverCompat);
app.route("/.well-known", wellKnown);

async function cleanup(env: Env) {
  const now = Date.now();
  const cutoff = now - Number(env.RETENTION_DAYS || 30) * 86400_000;
  await env.DB.batch([
    // Keep messages with an unexpired urgent receipt even if they're old.
    env.DB.prepare(
      `DELETE FROM messages WHERE (created_at < ? OR (expires_at IS NOT NULL AND expires_at < ?))
       AND id NOT IN (SELECT message_id FROM receipts WHERE acknowledged_at IS NULL AND cancelled_at IS NULL AND expire_at > ?)`,
    ).bind(cutoff, now - 86400_000, now),
    // Also sessions past their maximum age that were renewed beyond it before the cap existed.
    env.DB.prepare(
      `DELETE FROM sessions WHERE expires_at < ?
       OR (kind = 'mobile' AND created_at < ?) OR (kind != 'mobile' AND created_at < ?)`,
    ).bind(now, now - MOBILE_MAX_AGE, now - WEB_MAX_AGE),
    // Single-use app sign-in codes live for minutes; drop any that were never redeemed.
    env.DB.prepare("DELETE FROM mobile_codes WHERE expires_at < ?").bind(now),
    env.DB.prepare("DELETE FROM group_invites WHERE created_at <= ?").bind(now - INVITE_TTL),
  ]);
}

export default {
  fetch: app.fetch,
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(cleanup(env));
  },
} satisfies ExportedHandler<Env>;
