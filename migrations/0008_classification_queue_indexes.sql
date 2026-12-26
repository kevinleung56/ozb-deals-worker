-- Track classification state on deals so pending-classification checks can use
-- a partial index instead of scanning the whole (ever-growing) deals table.
ALTER TABLE deals ADD COLUMN classified INTEGER NOT NULL DEFAULT 0;

UPDATE deals
SET classified = 1
WHERE node_id IN (SELECT node_id FROM classifications);

-- Expression index for community-hot window checks and retention cutoffs
-- (both filter on COALESCE(posted_ts, first_seen_at)).
CREATE INDEX IF NOT EXISTS idx_deals_effective_posted
    ON deals (COALESCE(posted_ts, first_seen_at));

-- Partial index for the unclassified-deal queue ordering.
CREATE INDEX IF NOT EXISTS idx_deals_pending_classification
    ON deals (COALESCE(posted_ts, first_seen_at), node_id)
    WHERE classified = 0 AND expired = 0;
