-- The feed is polled, and counting unread and archived messages used to read a user's whole
-- history each time. These cover the feed, the archive and the unread messages separately.
-- deliveries_feed is still used by the previous version of the Worker, so it stays for now.
CREATE INDEX deliveries_inbox ON deliveries (user_id, created_at DESC, id DESC) WHERE deleted_at IS NULL;
CREATE INDEX deliveries_archive ON deliveries (user_id, created_at DESC, id DESC) WHERE deleted_at IS NOT NULL;
CREATE INDEX deliveries_unread ON deliveries (user_id, created_at DESC, id DESC)
  WHERE deleted_at IS NULL AND read_at IS NULL;

-- Urgent alerts still waiting for someone, which every feed load looks up. Not led by expire_at,
-- so that the limits on repeating alerts keep using receipts_repeating.
CREATE INDEX receipts_waiting ON receipts (message_id, expire_at)
  WHERE acknowledged_at IS NULL AND cancelled_at IS NULL AND expired_at IS NULL;
