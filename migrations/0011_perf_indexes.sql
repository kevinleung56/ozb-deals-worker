-- Composite indexes for cap/dedupe/summary queries that filter both status and
-- timestamp, and for feedback signal history ordering.
CREATE INDEX IF NOT EXISTS idx_notifications_status_sent_at
  ON notifications (status, sent_at);

CREATE INDEX IF NOT EXISTS idx_feedback_signal_created_at
  ON feedback (signal, created_at);
