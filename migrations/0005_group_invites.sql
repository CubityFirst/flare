-- Group invitations. Owners invite people by email, and nobody joins a group until they
-- accept. Invites are keyed by email rather than user, so inviting an address looks the same
-- whether or not it has a Flare account, and the person sees it once they sign in with it.
-- Existing memberships are kept as they are.
CREATE TABLE group_invites (
  id          TEXT PRIMARY KEY,
  group_id    TEXT NOT NULL REFERENCES groups (id) ON DELETE CASCADE,
  email       TEXT NOT NULL COLLATE NOCASE,   -- stored lowercased
  role        TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'member')),
  invited_by  TEXT REFERENCES users (id) ON DELETE SET NULL,
  created_at  INTEGER NOT NULL,
  -- Set when the invitee declines. Owners still see the invitation as pending until it
  -- expires, so a decline doesn't tell them the address has an account.
  declined_at INTEGER,
  UNIQUE (group_id, email)
);
CREATE INDEX group_invites_email ON group_invites (email);

-- Whether the identity provider said the email is verified, updated at each sign-in.
-- Invitations go by email, so only a verified address can see or accept them.
ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 0;
