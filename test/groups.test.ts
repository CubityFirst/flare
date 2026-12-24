import { describe, expect, it, vi } from "vitest";

// The routes import the urgent-alert Durable Object, whose base class only exists in the Workers runtime.
vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));

import { HTTPException } from "hono/http-exception";
import { Hono } from "hono";
import type { AppEnv, UserRow } from "../worker/lib/context";
import { sha256Hex } from "../worker/lib/encoding";
import { sendMessage } from "../worker/lib/send";
import { api, INVITE_TTL, MAX_PENDING_INVITES } from "../worker/routes/api";
import { sqliteEnv } from "./sqlite";

const ctx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;

const app = new Hono<AppEnv>()
  .onError((err, c) => c.json({ error: err.message }, err instanceof HTTPException ? err.status : 500))
  .route("/api", api);

const PEOPLE = ["alice", "bob", "carol", "admin"] as const;
type Person = (typeof PEOPLE)[number];

function userRow(id: Person): UserRow {
  return {
    id,
    oidc_iss: "i",
    oidc_sub: id,
    email: `${id}@example.com`,
    name: id,
    picture: null,
    role: id === "admin" ? "admin" : "user",
    status: "active",
    created_at: 0,
    last_login_at: Date.now(),
  };
}

/** A database with four signed-in people, and Alice owning group "team". */
async function setup() {
  const t = sqliteEnv();
  const now = Date.now();
  for (const id of PEOPLE) {
    const u = userRow(id);
    t.db
      .prepare(
        "INSERT INTO users (id, oidc_iss, oidc_sub, email, email_verified, name, role, status, created_at, last_login_at) VALUES (?, ?, ?, ?, 1, ?, ?, 'active', 0, ?)",
      )
      .run(u.id, u.oidc_iss, u.oidc_sub, u.email, u.name, u.role, now);
    t.db
      .prepare("INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
      .run(await sha256Hex(`token-${id}`), id, now, now + 86400_000);
  }
  t.db.prepare("INSERT INTO groups (id, slug, name, created_by, created_at) VALUES ('g1', 'team', 'Team', 'alice', 0)").run();
  t.db.prepare("INSERT INTO group_members (group_id, user_id, role, created_at) VALUES ('g1', 'alice', 'owner', 0)").run();

  const call = async (as: Person, method: string, path: string, body?: unknown) => {
    const res = await app.request(
      `/api${path}`,
      {
        method,
        headers: { cookie: `flare_session=token-${as}`, "x-flare": "1", "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      t.env,
      ctx,
    );
    return { status: res.status, body: (await res.json()) as any };
  };
  const isMember = (id: Person) =>
    Boolean(t.db.prepare("SELECT 1 FROM group_members WHERE group_id = 'g1' AND user_id = ?").get(id));
  const directTo = (from: Person, to: Person, priority = 0) =>
    sendMessage(t.env, ctx, userRow(from), null, { message: "hi", to: `user:${to}@example.com`, priority });
  const notified = (messageId: string, userId: Person) =>
    (t.db.prepare("SELECT notify FROM deliveries WHERE message_id = ? AND user_id = ?").get(messageId, userId) as { notify: number })
      .notify;
  return { ...t, call, isMember, directTo, notified };
}

describe("group invitations", () => {
  it("answers the same whether or not the email has an account, and adds nobody", async () => {
    const t = await setup();
    const known = await t.call("alice", "POST", "/groups/g1/invites", { email: "Bob@Example.com" });
    const unknown = await t.call("alice", "POST", "/groups/g1/invites", { email: "nobody@example.com" });
    expect(known.status).toBe(201);
    expect(unknown.status).toBe(201);
    expect(Object.keys(known.body).sort()).toEqual(Object.keys(unknown.body).sort());
    expect(known.body.email).toBe("bob@example.com");
    expect(t.isMember("bob")).toBe(false);

    const group = await t.call("alice", "GET", "/groups/g1");
    expect(group.body.members.map((m: { userId: string }) => m.userId)).toEqual(["alice"]);
    expect(group.body.invites.map((i: { email: string }) => i.email).sort()).toEqual(["bob@example.com", "nobody@example.com"]);
  });

  it("only joins the group once the invitee accepts", async () => {
    const t = await setup();
    await t.call("alice", "POST", "/groups/g1/invites", { email: "bob@example.com" });
    const mine = await t.call("bob", "GET", "/invites");
    expect(mine.body).toHaveLength(1);
    expect(mine.body[0]).toMatchObject({ groupId: "g1", groupName: "Team", groupSlug: "team", role: "member", invitedBy: "alice" });
    // Carol can't see or accept Bob's invitation.
    expect((await t.call("carol", "GET", "/invites")).body).toEqual([]);
    expect((await t.call("carol", "POST", `/invites/${mine.body[0].id}/accept`)).status).toBe(404);
    expect(t.isMember("carol")).toBe(false);

    const accepted = await t.call("bob", "POST", `/invites/${mine.body[0].id}/accept`);
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({ id: "g1", myRole: "member" });
    expect(t.isMember("bob")).toBe(true);
    expect((await t.call("bob", "GET", "/invites")).body).toEqual([]);
    expect((await t.call("alice", "GET", "/groups/g1")).body.invites).toEqual([]);
    // Inviting a member again says so; the members list already shows them.
    expect((await t.call("alice", "POST", "/groups/g1/invites", { email: "bob@example.com" })).status).toBe(409);
  });

  it("gives the invited role on accepting", async () => {
    const t = await setup();
    await t.call("alice", "POST", "/groups/g1/invites", { email: "bob@example.com", role: "owner" });
    const [invite] = (await t.call("bob", "GET", "/invites")).body;
    expect((await t.call("bob", "POST", `/invites/${invite.id}/accept`)).body.myRole).toBe("owner");
  });

  it("lets the invitee decline and the owner cancel", async () => {
    const t = await setup();
    await t.call("alice", "POST", "/groups/g1/invites", { email: "bob@example.com" });
    const [invite] = (await t.call("bob", "GET", "/invites")).body;
    // Declining someone else's invitation does nothing.
    await t.call("carol", "POST", `/invites/${invite.id}/decline`);
    expect((await t.call("bob", "GET", "/invites")).body).toHaveLength(1);
    await t.call("bob", "POST", `/invites/${invite.id}/decline`);
    expect((await t.call("bob", "GET", "/invites")).body).toEqual([]);
    expect((await t.call("bob", "POST", `/invites/${invite.id}/accept`)).status).toBe(404);
    // The owner still sees it as pending, like an invitation to an address with no account,
    // and inviting again doesn't put it back in front of Bob.
    expect((await t.call("alice", "GET", "/groups/g1")).body.invites.map((i: { email: string }) => i.email)).toEqual([
      "bob@example.com",
    ]);
    await t.call("alice", "POST", "/groups/g1/invites", { email: "bob@example.com" });
    expect((await t.call("bob", "GET", "/invites")).body).toEqual([]);

    const created = await t.call("alice", "POST", "/groups/g1/invites", { email: "carol@example.com" });
    expect((await t.call("alice", "DELETE", `/groups/g1/invites/${created.body.id}`)).status).toBe(200);
    expect((await t.call("carol", "GET", "/invites")).body).toEqual([]);
  });

  it("needs a new invitation to rejoin after leaving", async () => {
    const t = await setup();
    await t.call("alice", "POST", "/groups/g1/invites", { email: "bob@example.com" });
    const [invite] = (await t.call("bob", "GET", "/invites")).body;
    await t.call("bob", "POST", `/invites/${invite.id}/accept`);
    // An invitation left over from a renewal mustn't let Bob back in after he leaves.
    t.db.prepare("INSERT INTO group_invites (id, group_id, email, created_at) VALUES ('stale', 'g1', 'bob@example.com', ?)").run(Date.now());
    await t.call("bob", "DELETE", "/groups/g1/members/bob");
    expect(t.isMember("bob")).toBe(false);
    expect((await t.call("bob", "GET", "/invites")).body).toEqual([]);
    // The old route used to add people straight away; now it only invites.
    expect((await t.call("alice", "POST", "/groups/g1/members", { email: "bob@example.com" })).status).toBe(201);
    expect(t.isMember("bob")).toBe(false);
    expect((await t.call("bob", "GET", "/invites")).body).toHaveLength(1);
  });

  it("grants only what the invitation says when it's accepted", async () => {
    const t = await setup();
    await t.call("alice", "POST", "/groups/g1/invites", { email: "bob@example.com", role: "owner" });
    const [invite] = (await t.call("bob", "GET", "/invites")).body;
    // Alice changes her mind about making Bob an owner after he has seen the invitation.
    await t.call("alice", "POST", "/groups/g1/invites", { email: "bob@example.com", role: "member" });
    expect((await t.call("bob", "POST", `/invites/${invite.id}/accept`)).body.myRole).toBe("member");

    const created = await t.call("alice", "POST", "/groups/g1/invites", { email: "carol@example.com" });
    await t.call("alice", "DELETE", `/groups/g1/invites/${created.body.id}`);
    expect((await t.call("carol", "POST", `/invites/${created.body.id}/accept`)).status).toBe(404);
    expect(t.isMember("carol")).toBe(false);
  });

  it("needs an email the identity provider verified", async () => {
    const t = await setup();
    t.db.prepare("UPDATE users SET email_verified = 0 WHERE id = 'bob'").run();
    const created = await t.call("alice", "POST", "/groups/g1/invites", { email: "bob@example.com" });
    expect((await t.call("bob", "GET", "/invites")).body).toEqual([]);
    expect((await t.call("bob", "POST", `/invites/${created.body.id}/accept`)).status).toBe(404);
    await t.call("bob", "POST", `/invites/${created.body.id}/decline`);
    expect(t.isMember("bob")).toBe(false);
    t.db.prepare("UPDATE users SET email_verified = 1 WHERE id = 'bob'").run();
    expect((await t.call("bob", "GET", "/invites")).body).toHaveLength(1);
  });

  it("caps open invitations per group", async () => {
    const t = await setup();
    for (let i = 0; i < MAX_PENDING_INVITES; i++) {
      expect((await t.call("alice", "POST", "/groups/g1/invites", { email: `p${i}@example.com` })).status).toBe(201);
    }
    expect((await t.call("alice", "POST", "/groups/g1/invites", { email: "one-more@example.com" })).status).toBe(400);
    // Renewing one that's already open still works.
    expect((await t.call("alice", "POST", "/groups/g1/invites", { email: "p0@example.com" })).status).toBe(201);
  });

  it("only lets the group's owners cancel its invitations", async () => {
    const t = await setup();
    const created = await t.call("alice", "POST", "/groups/g1/invites", { email: "carol@example.com" });
    t.db.prepare("INSERT INTO group_members (group_id, user_id, created_at) VALUES ('g1', 'bob', 0)").run();
    expect((await t.call("bob", "DELETE", `/groups/g1/invites/${created.body.id}`)).status).toBe(403);
    // Bob owns another group, which doesn't let him cancel this one's invitations.
    t.db.prepare("INSERT INTO groups (id, slug, name, created_at) VALUES ('g2', 'bobs', 'Bobs', 0)").run();
    t.db.prepare("INSERT INTO group_members (group_id, user_id, role, created_at) VALUES ('g2', 'bob', 'owner', 0)").run();
    await t.call("bob", "DELETE", `/groups/g2/invites/${created.body.id}`);
    expect((await t.call("carol", "GET", "/invites")).body).toHaveLength(1);
  });

  it("matches the invitee's email whatever its case", async () => {
    const t = await setup();
    t.db.prepare("UPDATE users SET email = 'Bob@Example.COM' WHERE id = 'bob'").run();
    await t.call("alice", "POST", "/groups/g1/invites", { email: "bob@example.com" });
    const [invite] = (await t.call("bob", "GET", "/invites")).body;
    expect((await t.call("bob", "POST", `/invites/${invite.id}/accept`)).status).toBe(200);
    expect((await t.call("alice", "POST", "/groups/g1/invites", { email: "BOB@example.com" })).status).toBe(409);
  });

  it("only lets owners (and admins) invite", async () => {
    const t = await setup();
    t.db.prepare("INSERT INTO group_members (group_id, user_id, created_at) VALUES ('g1', 'bob', 0)").run();
    expect((await t.call("bob", "POST", "/groups/g1/invites", { email: "carol@example.com" })).status).toBe(403);
    expect((await t.call("carol", "POST", "/groups/g1/invites", { email: "carol@example.com" })).status).toBe(403);
    expect((await t.call("bob", "GET", "/groups/g1")).body.invites).toBeUndefined();
    expect((await t.call("admin", "POST", "/groups/g1/invites", { email: "carol@example.com" })).status).toBe(201);
    expect(t.isMember("carol")).toBe(false);
  });

  it("ignores expired invitations", async () => {
    const t = await setup();
    await t.call("alice", "POST", "/groups/g1/invites", { email: "bob@example.com" });
    const [invite] = (await t.call("bob", "GET", "/invites")).body;
    t.db.prepare("UPDATE group_invites SET created_at = ?").run(Date.now() - INVITE_TTL - 1);
    expect((await t.call("bob", "GET", "/invites")).body).toEqual([]);
    expect((await t.call("bob", "POST", `/invites/${invite.id}/accept`)).status).toBe(404);
    expect((await t.call("alice", "GET", "/groups/g1")).body.invites).toEqual([]);
  });
});

describe("a group's last owner", () => {
  const LAST_OWNER = /needs at least one owner/;
  /** Alice and Bob both own the group, and Bob leaves just as the next change to its members is about to be written. */
  async function bobLeavesMeanwhile() {
    const t = await setup();
    t.db.prepare("INSERT INTO group_members (group_id, user_id, role, created_at) VALUES ('g1', 'bob', 'owner', 0)").run();
    const prepare = t.env.DB.prepare.bind(t.env.DB);
    t.env.DB.prepare = (sql: string) => {
      if (/^\s*(DELETE FROM|UPDATE) group_members/.test(sql)) t.db.exec("DELETE FROM group_members WHERE user_id = 'bob'");
      return prepare(sql);
    };
    return t;
  }

  it("can't leave, be removed or be demoted", async () => {
    const t = await setup();
    for (const [as, method, body] of [
      ["alice", "DELETE", undefined],
      ["admin", "DELETE", undefined],
      ["alice", "PATCH", { role: "member" }],
    ] as const) {
      const res = await t.call(as, method, "/groups/g1/members/alice", body);
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(LAST_OWNER);
    }
    expect((await t.call("alice", "GET", "/groups/g1")).body.myRole).toBe("owner");
  });

  it.each([
    ["leave", "DELETE", undefined],
    ["are demoted", "PATCH", { role: "member" }],
  ])("stays when the other owner leaves at the moment they %s", async (_, method, body) => {
    const t = await bobLeavesMeanwhile();
    const res = await t.call("alice", method, "/groups/g1/members/alice", body);
    expect(t.isMember("bob")).toBe(false);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(LAST_OWNER);
    expect((await t.call("alice", "GET", "/groups/g1")).body.myRole).toBe("owner");
  });

  it("can leave once someone else is an owner", async () => {
    const t = await setup();
    t.db.prepare("INSERT INTO group_members (group_id, user_id, created_at) VALUES ('g1', 'bob', 0)").run();
    expect((await t.call("alice", "PATCH", "/groups/g1/members/bob", { role: "owner" })).status).toBe(200);
    expect((await t.call("alice", "DELETE", "/groups/g1/members/alice")).status).toBe(200);
    expect(t.isMember("alice")).toBe(false);
    expect((await t.call("bob", "GET", "/groups/g1")).body.myRole).toBe("owner");
  });
});

describe("direct sends", () => {
  it("need a shared group, and a pending invitation isn't one", async () => {
    const t = await setup();
    await expect(t.directTo("alice", "bob")).rejects.toThrow(/unauthorised recipient/);
    await t.call("alice", "POST", "/groups/g1/invites", { email: "bob@example.com" });
    await expect(t.directTo("alice", "bob")).rejects.toThrow(/unauthorised recipient/);
    await expect(t.directTo("bob", "alice")).rejects.toThrow(/unauthorised recipient/);
  });

  it("notify unless the recipient muted every group they share with the sender", async () => {
    const t = await setup();
    t.db.prepare("INSERT INTO group_members (group_id, user_id, created_at) VALUES ('g1', 'bob', 0)").run();
    const loud = await t.directTo("alice", "bob");
    expect(t.notified(loud.id, "bob")).toBe(1);

    t.db.prepare("UPDATE group_members SET muted = 1 WHERE user_id = 'bob'").run();
    const quiet = await t.directTo("alice", "bob", 2);
    expect(t.notified(quiet.id, "bob")).toBe(0);
    // An urgent alert that notifies nobody doesn't repeat.
    expect(t.started).toHaveLength(0);

    // Sharing another group Bob hasn't muted makes direct messages notify again.
    t.db.prepare("INSERT INTO groups (id, slug, name, created_at) VALUES ('g2', 'other', 'Other', 0)").run();
    t.db.prepare("INSERT INTO group_members (group_id, user_id, created_at) VALUES ('g2', 'alice', 0), ('g2', 'bob', 0)").run();
    expect(t.notified((await t.directTo("alice", "bob")).id, "bob")).toBe(1);
  });

  it("from admins reach anyone and notify", async () => {
    const t = await setup();
    expect(t.notified((await t.directTo("admin", "carol")).id, "carol")).toBe(1);
  });
});
