-- Per-product shipping fee (cents per unit), set by the operator for each
-- product. Additive: existing products default to 0 (ships free) until edited.
ALTER TABLE `products` ADD `shipping_cents` int unsigned NOT NULL DEFAULT 0;
