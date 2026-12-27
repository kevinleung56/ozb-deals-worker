-- Previous price baseline for discovery gates and maybe rechecks after a new low.
ALTER TABLE product_prices ADD COLUMN previous_best_price_cents INTEGER;
ALTER TABLE product_prices ADD COLUMN previous_best_node_id INTEGER;
