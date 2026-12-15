-- Urgent alerts that are still repeating. The caps on repeating alerts (worker/lib/limits.ts)
-- count these on every urgent send; without this index that meant scanning every message and
-- receipt kept for the retention period. The WHERE clause must match the caps' query.
CREATE INDEX receipts_repeating ON receipts (expire_at)
  WHERE retry_seconds > 0 AND acknowledged_at IS NULL AND cancelled_at IS NULL AND expired_at IS NULL;
