import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { ADMIN_FRESH_FOR, type AppEnv, type UserRow, withEffectiveRole } from "../worker/lib/context";
import { loadSessionUser, MOBILE_MAX_AGE, WEB_MAX_AGE } from "../worker/lib/session";

const DAY = 24 * 3600 * 1000;
const now = Date.now();

const baseUser: UserRow = {
  id: "u1",
  oidc_iss: "https://auth.example",
  oidc_sub: "s1",
  email: "a@example.com",
  name: "A",
  picture: null,
  role: "admin",
  status: "active",
  created_at: now - 400 * DAY,
  last_login_at: now - DAY,
};

describe("withEffectiveRole", () => {
  it("keeps admin rights shortly after sign-in", () => {
    expect(withEffectiveRole(baseUser, now).role).toBe("admin");
  });

  it("drops admin rights once the last sign-in is too old", () => {
    expect(withEffectiveRole({ ...baseUser, last_login_at: now - ADMIN_FRESH_FOR - 1 }, now).role).toBe("user");
    expect(withEffectiveRole({ ...baseUser, last_login_at: null }, now).role).toBe("user");
  });

  it("leaves normal users alone", () => {
    const u = { ...baseUser, role: "user" as const, last_login_at: null };
    expect(withEffectiveRole(u, now)).toBe(u);
  });
});

/** Runs loadSessionUser against a fake database holding one session. */
async function load(session: { kind: "web" | "mobile"; created_at: number; expires_at: number }, user = baseUser) {
  const updates: unknown[][] = [];
  const db = {
    prepare: (sql: string) => ({
      bind: (...args: unknown[]) => ({
        first: async () => ({
          ...user,
          session_created_at: session.created_at,
          session_expires_at: session.expires_at,
          session_kind: session.kind,
        }),
        run: async () => {
          if (sql.startsWith("UPDATE sessions")) updates.push(args);
        },
      }),
    }),
  };
  const app = new Hono<AppEnv>().get("/", async (c) => c.json({ user: await loadSessionUser(c) }));
  const headers: Record<string, string> =
    session.kind === "mobile"
      ? { authorization: `Bearer ${"t".repeat(43)}` }
      : { cookie: `flare_session=${"t".repeat(43)}` };
  const pending: Promise<unknown>[] = [];
  const res = await app.request("https://flare.test/", { headers }, { DB: db } as unknown as Env, {
    waitUntil: (p: Promise<unknown>) => pending.push(p),
    passThroughOnException: () => {},
    props: {},
  } as unknown as ExecutionContext);
  await Promise.all(pending);
  const body = (await res.json()) as { user: UserRow | null };
  return { user: body.user, updates, cookie: res.headers.get("set-cookie") };
}

describe("loadSessionUser", () => {
  it("ends a web session at its maximum age, however recently it was renewed", async () => {
    const r = await load({ kind: "web", created_at: now - WEB_MAX_AGE - 1000, expires_at: now + 20 * DAY });
    expect(r.user).toBeNull();
  });

  it("ends an app session at its maximum age", async () => {
    const r = await load({ kind: "mobile", created_at: now - MOBILE_MAX_AGE - 1000, expires_at: now + 200 * DAY });
    expect(r.user).toBeNull();
  });

  it("doesn't renew a session past its maximum age", async () => {
    const created = now - 20 * DAY;
    const r = await load({ kind: "web", created_at: created, expires_at: now + DAY });
    expect(r.user?.id).toBe("u1");
    expect(r.updates).toHaveLength(1);
    const [expires] = r.updates[0] as [number];
    expect(expires).toBeLessThanOrEqual(created + WEB_MAX_AGE);
    // The cookie lasts only as long as the session can.
    const maxAge = Number(/Max-Age=(\d+)/.exec(r.cookie ?? "")?.[1]);
    expect(maxAge).toBeLessThanOrEqual(10 * 24 * 3600);
  });

  it("returns the user's effective role", async () => {
    const stale = { ...baseUser, last_login_at: now - ADMIN_FRESH_FOR - DAY };
    const r = await load({ kind: "mobile", created_at: now - 40 * DAY, expires_at: now + 300 * DAY }, stale);
    expect(r.user?.role).toBe("user");
  });
});
