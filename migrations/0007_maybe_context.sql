-- More context for maybe second-pass + retry attempts.
ALTER TABLE maybe_rechecks ADD COLUMN product_key TEXT;
ALTER TABLE maybe_rechecks ADD COLUMN price_cents INTEGER;
ALTER TABLE maybe_rechecks ADD COLUMN previous_best_price_cents INTEGER;
ALTER TABLE maybe_rechecks ADD COLUMN previous_best_node_id INTEGER;
ALTER TABLE maybe_rechecks ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
