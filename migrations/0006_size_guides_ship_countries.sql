-- Size guides on products, and per-variant shipping countries (a product can mix blanks that
-- print in different places, e.g. an AU-only classic tee and a worldwide heavyweight tee).
ALTER TABLE products ADD COLUMN size_guide TEXT;   -- JSON SizeGuide[] (see db.ts), null = none
ALTER TABLE variants ADD COLUMN ship_countries TEXT; -- JSON ["AU","NZ"], null = wherever the shop ships
