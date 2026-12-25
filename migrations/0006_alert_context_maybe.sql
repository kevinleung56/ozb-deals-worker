-- Alert display context + delayed second-pass queue for maybe verdicts.
ALTER TABLE notifications ADD COLUMN alert_context TEXT;

CREATE TABLE IF NOT EXISTS maybe_rechecks (
  node_id INTEGER PRIMARY KEY,
  created_at INTEGER NOT NULL,
  recheck_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
);

CREATE INDEX IF NOT EXISTS idx_maybe_rechecks_due ON maybe_rechecks (status, recheck_at);
