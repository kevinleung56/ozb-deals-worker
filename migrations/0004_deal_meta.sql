-- Latest RSS community snapshot per deal + indexes for digests/retention.
CREATE TABLE IF NOT EXISTS deal_meta (
  node_id INTEGER PRIMARY KEY,
  votes_up INTEGER NOT NULL DEFAULT 0,
  votes_down INTEGER NOT NULL DEFAULT 0,
  comment_count INTEGER NOT NULL DEFAULT 0,
  click_count INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER,
  expired_flag INTEGER NOT NULL DEFAULT 0,
  title_note TEXT NOT NULL DEFAULT '',
  fetched_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_deal_meta_fetched_at ON deal_meta (fetched_at);
CREATE INDEX IF NOT EXISTS idx_deals_first_seen_at ON deals (first_seen_at);
CREATE INDEX IF NOT EXISTS idx_classifications_classified_at ON classifications (classified_at);
CREATE INDEX IF NOT EXISTS idx_notifications_sent_at ON notifications (sent_at);
CREATE INDEX IF NOT EXISTS idx_notifications_created_at ON notifications (created_at);
