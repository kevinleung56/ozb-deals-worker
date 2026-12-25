-- One aggregate price-history row per normalised product key.
CREATE TABLE IF NOT EXISTS product_prices (
  product_key TEXT PRIMARY KEY,
  product_label TEXT NOT NULL DEFAULT '',
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  last_price_cents INTEGER NOT NULL,
  last_node_id INTEGER NOT NULL,
  observations INTEGER NOT NULL DEFAULT 0,
  best_seen_price_cents INTEGER NOT NULL,
  best_seen_node_id INTEGER NOT NULL,
  best_seen_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_product_prices_last_seen ON product_prices (last_seen_at);
