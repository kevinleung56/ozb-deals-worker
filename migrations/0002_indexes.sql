-- Queue ordering for unclassified deals counts failed classifier attempts per deal.
CREATE INDEX IF NOT EXISTS idx_classifier_calls_node ON classifier_calls (node_id, ok);
