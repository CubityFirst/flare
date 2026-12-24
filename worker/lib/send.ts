import { BUILTIN_SOUND_SLUGS, PUSHOVER_SOUNDS } from "@shared/sounds";
import type { Priority, SendMessageResponse } from "@shared/types";
import { z } from "zod";
import { type AppRow, fail, parse, type UserRow } from "./context";
import { randomId } from "./encoding";
import { buildPushContent, pushToTargets } from "./push";
import { insertReceiptStatement, NOT_REPEATING_WARNING, REPEATS_FAILED_WARNING } from "./limits";
import { startRepeats } from "./receipts";
import { retry as withRetry, sleep } from "./retry";

const intLike = z.union([z.number(), z.string().trim().regex(/^-?\d+$/).transform(Number)]);
const boolLike = z.union([z.boolean(), z.enum(["1", "0", "true", "false", ""]).transform((v) => v === "1" || v === "true")]);
const blankToUndefined = (v: unknown) => (v === "" || v === null ? undefined : v);

const httpUrl = z
  .string()
  .trim()
  .max(1024)
  .refine((v) => /^https?:\/\//i.test(v), "must be an http(s) URL");

export const sendSchema = z.object({
  message: z.string().trim().min(1, "message is required").max(4096),
  title: z.preprocess(blankToUndefined, z.string().trim().max(250).optional()),
  to: z.preprocess(
    blankToUndefined,
    z.union([z.string().max(2000), z.array(z.string().max(320)).max(20)]).optional(),
  ),
  // Pushover clients send `user`; treat it as an alias for `to`.
  user: z.preprocess(blankToUndefined, z.string().max(2000).optional()),
  priority: z.preprocess(blankToUndefined, intLike.pipe(z.number().int().min(-2).max(2)).optional()),
  sound: z.preprocess(blankToUndefined, z.string().trim().max(64).optional()),
  url: z.preprocess(blankToUndefined, httpUrl.optional()),
  url_title: z.preprocess(blankToUndefined, z.string().trim().max(100).optional()),
  html: z.preprocess(blankToUndefined, boolLike.optional()),
  ttl: z.preprocess(blankToUndefined, intLike.pipe(z.number().int().min(1).max(365 * 86400)).optional()),
  retry: z.preprocess(blankToUndefined, intLike.pipe(z.number().int().min(30, "retry must be at least 30")).optional()),
  expire: z.preprocess(
    blankToUndefined,
    intLike.pipe(z.number().int().min(30).max(10800, "expire must be at most 10800")).optional(),
  ),
  callback: z.preprocess(
    blankToUndefined,
    z
      .string()
      .trim()
      .max(1024)
      .refine((v) => /^https:\/\//i.test(v), "callback must be an https URL")
      .optional(),
  ),
  app_id: z.preprocess(blankToUndefined, z.string().max(64).optional()),
});

export type SendInput = z.infer<typeof sendSchema>;

const MAX_RECIPIENT_SPECS = 20;

/** userId -> { groupId the delivery came via (null for direct), notify } */
type RecipientMap = Map<string, { groupId: string | null; notify: boolean }>;

function splitSpecs(to: SendInput["to"] | undefined, user: string | undefined): string[] {
  const raw = to ?? user;
  const list = raw === undefined ? ["me"] : Array.isArray(raw) ? raw : raw.split(",");
  const specs = [...new Set(list.map((s) => s.trim()).filter(Boolean))];
  if (specs.length === 0) return ["me"];
  if (specs.length > MAX_RECIPIENT_SPECS) fail(400, `At most ${MAX_RECIPIENT_SPECS} recipients per message`);
  return specs;
}

/**
 * Whether `sender` may send directly to `recipient`, judged by the groups they share:
 * null when they share none, otherwise whether it should notify. A direct message only
 * notifies if the recipient hasn't muted every group they share with the sender, so muting
 * a group also quiets direct messages from people you only know through it.
 */
async function sharedGroupNotify(env: Env, sender: string, recipient: string): Promise<boolean | null> {
  const row = await env.DB.prepare(
    `SELECT MAX(y.muted = 0) AS notify FROM group_members x JOIN group_members y ON x.group_id = y.group_id
     WHERE x.user_id = ? AND y.user_id = ?`,
  )
    .bind(sender, recipient)
    .first<{ notify: number | null }>();
  return row?.notify == null ? null : Boolean(row.notify);
}

/**
 * Resolves recipient specs to users, enforcing who the sender may reach:
 * - "me": the sender (for API keys, the app owner)
 * - "user:<email>" / "<email>": admins can reach anyone; others only people they share a group
 *   with, and only notifying if the recipient hasn't muted all of those groups
 * - "group:<slug>" / "<slug>": the sender must be a member (admins can send to any group)
 */
export async function resolveRecipients(env: Env, sender: UserRow, specs: string[]): Promise<RecipientMap> {
  const out: RecipientMap = new Map();
  const add = (userId: string, groupId: string | null, notify: boolean) => {
    const existing = out.get(userId);
    // A direct delivery, or any non-muted path, wins.
    if (!existing) out.set(userId, { groupId, notify });
    else out.set(userId, { groupId: existing.groupId && groupId ? existing.groupId : null, notify: existing.notify || notify });
  };

  for (const spec of specs) {
    const lower = spec.toLowerCase();
    if (lower === "me") {
      add(sender.id, null, true);
      continue;
    }
    let kind: "user" | "group";
    let value: string;
    if (lower.startsWith("user:")) [kind, value] = ["user", lower.slice(5)];
    else if (lower.startsWith("group:")) [kind, value] = ["group", lower.slice(6)];
    else if (lower.includes("@")) [kind, value] = ["user", lower];
    else [kind, value] = ["group", lower];

    if (kind === "user") {
      const target = await env.DB.prepare(
        "SELECT id FROM users WHERE email = ? COLLATE NOCASE AND status = 'active' LIMIT 1",
      )
        .bind(value)
        .first<{ id: string }>();
      const notify =
        target && (sender.role === "admin" || target.id === sender.id || (await sharedGroupNotify(env, sender.id, target.id)));
      if (!target || notify == null) fail(400, `Unknown or unauthorised recipient: ${spec}`);
      add(target.id, null, notify);
      continue;
    }

    const group = await env.DB.prepare("SELECT id FROM groups WHERE slug = ?").bind(value).first<{ id: string }>();
    if (!group) fail(400, `Unknown or unauthorised recipient: ${spec}`);
    const { results: members } = await env.DB.prepare(
      `SELECT gm.user_id, gm.muted FROM group_members gm JOIN users u ON u.id = gm.user_id
       WHERE gm.group_id = ? AND u.status = 'active'`,
    )
      .bind(group.id)
      .all<{ user_id: string; muted: number }>();
    if (sender.role !== "admin" && !members.some((m) => m.user_id === sender.id)) {
      fail(400, `Unknown or unauthorised recipient: ${spec}`);
    }
    for (const m of members) add(m.user_id, group.id, !m.muted);
  }
  return out;
}

async function findSound(env: Env, sender: UserRow, slug: string) {
  const s = slug.toLowerCase();
  if (BUILTIN_SOUND_SLUGS.has(s)) return { sound: s, soundUrl: null };
  const row = await env.DB.prepare("SELECT id FROM sounds WHERE user_id = ? AND slug = ?")
    .bind(sender.id, s)
    .first<{ id: string }>();
  return row && { sound: s, soundUrl: `/api/sounds/${row.id}/file` };
}

async function resolveSound(env: Env, sender: UserRow, app: AppRow | null, slug: string | undefined, pushover: boolean) {
  const fallback = { sound: null, soundUrl: null };
  const wanted = slug ?? app?.default_sound;
  if (!wanted) return fallback;
  const found = await findSound(env, sender, wanted);
  if (found) return found;
  if (!pushover) fail(400, `Unknown sound: ${wanted}`);
  // Tools written for Pushover send its sound names, and sometimes ones from a Pushover account.
  // The message matters more than its sound, so fall back rather than refuse it.
  const name = wanted.toLowerCase();
  if (Object.hasOwn(PUSHOVER_SOUNDS, name)) return { sound: PUSHOVER_SOUNDS[name], soundUrl: null };
  return (slug && app?.default_sound && (await findSound(env, sender, app.default_sound))) || fallback;
}

/** How long the first push waits to learn whether the alert will repeat. */
const PUSH_WAIT_MS = 1000;

export async function sendMessage(
  env: Env,
  ctx: ExecutionContext,
  sender: UserRow,
  app: AppRow | null,
  rawInput: unknown,
  { pushover = false } = {},
): Promise<SendMessageResponse> {
  const input = parse(sendSchema, rawInput);
  const priority = (input.priority ?? app?.default_priority ?? 0) as Priority;
  const specs = splitSpecs(input.to, input.user);
  const recipients = await resolveRecipients(env, sender, specs);
  if (recipients.size === 0) fail(400, "No active recipients");

  const { sound, soundUrl } = await resolveSound(env, sender, app, input.sound, pushover);
  const now = Date.now();
  const messageId = randomId();
  const isUrgent = priority === 2;
  const receiptId = isUrgent ? randomId(30) : null;
  const retry = input.retry ?? 60;
  const expireAt = now + (input.expire ?? 3600) * 1000;

  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(
      `INSERT INTO messages (id, app_id, app_name, sender_user_id, title, body, html, priority, sound, sound_url,
         url, url_title, targets, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      messageId,
      app?.id ?? null,
      app?.name ?? null,
      sender.id,
      input.title ?? null,
      input.message,
      input.html ? 1 : 0,
      priority,
      sound,
      soundUrl,
      input.url ?? null,
      input.url_title ?? null,
      JSON.stringify(specs),
      now,
      input.ttl ? now + input.ttl * 1000 : null,
    ),
  ];

  const targets: { deliveryId: string; userId: string }[] = [];
  for (const [userId, r] of recipients) {
    const deliveryId = randomId();
    stmts.push(
      env.DB.prepare(
        "INSERT INTO deliveries (id, message_id, user_id, group_id, created_at, notify) VALUES (?, ?, ?, ?, ?, ?)",
      ).bind(deliveryId, messageId, userId, r.groupId, now, r.notify ? 1 : 0),
    );
    if (r.notify) targets.push({ deliveryId, userId });
  }

  if (receiptId) {
    // Over a cap on repeating alerts, the receipt gets retry_seconds = 0: the alert goes out once
    // and can be acknowledged, but doesn't repeat. Decided inside this batch (see limits.ts).
    // An alert that notifies nobody (everyone muted it) has nothing to repeat, so it never does
    // and doesn't take up a place under the caps.
    stmts.push(
      insertReceiptStatement(env, {
        id: receiptId,
        messageId,
        senderId: sender.id,
        appId: app?.id ?? null,
        retry: targets.length ? retry : 0,
        expireAt,
        callback: input.callback ?? null,
        now,
      }),
    );
  }
  const results = await env.DB.batch<{ retry_seconds: number }>(stmts);
  const mayRepeat = Boolean(receiptId && (results.at(-1)?.results[0]?.retry_seconds ?? 0) > 0);
  const starting = receiptId && mayRepeat ? startRepeats(env, receiptId, retry, expireAt) : null;

  const push = async () => {
    // Only an alert that repeats says so: the phone rings on its own when an expected repeat is
    // missing, and must not for one that was only ever going to be sent once. Scheduling is
    // normally instant; if it isn't, the alert goes out now and the first repeat says it.
    const repeats = starting !== null && (await Promise.race([starting, sleep(PUSH_WAIT_MS).then(() => false)]));
    const content = buildPushContent({
      id: messageId,
      title: input.title ?? null,
      body: input.message,
      html: Boolean(input.html),
      priority,
      sound,
      soundUrl,
      url: input.url ?? null,
      appName: app?.name ?? null,
      receipt: receiptId,
      ...(repeats ? { retrySeconds: retry, expireAt } : {}),
    });
    await pushToTargets(env, targets, content, {
      // A repeating alert is re-sent soon anyway; one that won't repeat should wait for an
      // offline phone until the alert expires.
      ttl: isUrgent ? (repeats ? Math.min(retry * 2, 3600) : Math.ceil((expireAt - now) / 1000)) : input.ttl,
      topic: receiptId ?? undefined,
    });
  };
  if (priority > -2 && targets.length) ctx.waitUntil(push().catch((e) => console.error("push fan-out failed", e)));

  // The message is stored and on its way by now, so failing here must not look like a failed
  // send: the caller would send it again.
  const failedToRepeat = starting !== null && !(await starting);
  if (failedToRepeat) {
    // The receipt then says it isn't repeating, and a timer that did start after all stops itself.
    await withRetry(() => env.DB.prepare("UPDATE receipts SET retry_seconds = 0 WHERE id = ?").bind(receiptId).run()).catch(
      (e) => console.error("marking a receipt as not repeating failed", e),
    );
  }
  const warning = failedToRepeat ? REPEATS_FAILED_WARNING : receiptId && targets.length && !mayRepeat ? NOT_REPEATING_WARNING : null;

  return {
    id: messageId,
    recipients: recipients.size,
    ...(receiptId ? { receipt: receiptId } : {}),
    ...(warning ? { warning } : {}),
  };
}
