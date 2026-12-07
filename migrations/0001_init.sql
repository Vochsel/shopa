-- Shopa store schema (Cloudflare D1 / SQLite).
-- Money is integer minor units (cents). JSON columns hold plain JSON text.

CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY,
  handle TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  description_html TEXT NOT NULL DEFAULT '',
  product_type TEXT NOT NULL DEFAULT '',
  vendor TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '[]',
  options TEXT NOT NULL DEFAULT '[]',          -- ["Colour","Size"]
  status TEXT NOT NULL DEFAULT 'draft',        -- draft | active | archived
  seo_title TEXT,
  seo_description TEXT,
  source TEXT,                                 -- e.g. shopify:123456
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS variants (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT 'Default',
  sku TEXT,
  price INTEGER NOT NULL,
  compare_at_price INTEGER,
  option1 TEXT, option2 TEXT, option3 TEXT,
  position INTEGER NOT NULL DEFAULT 0,
  available INTEGER NOT NULL DEFAULT 1,
  weight_grams INTEGER,
  image_id TEXT,
  pod_provider TEXT,                           -- printful | null (manual)
  pod_variant_id TEXT,                         -- provider catalog variant id
  pod_files TEXT NOT NULL DEFAULT '[]',        -- [{type,url}] print files
  pod_options TEXT NOT NULL DEFAULT '[]',      -- provider item options (thread colours etc)
  source TEXT
);
CREATE INDEX IF NOT EXISTS variants_product ON variants(product_id, position);

CREATE TABLE IF NOT EXISTS images (
  id TEXT PRIMARY KEY,
  product_id TEXT REFERENCES products(id) ON DELETE CASCADE,
  r2_key TEXT NOT NULL,
  alt TEXT NOT NULL DEFAULT '',
  position INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL DEFAULT 'product',        -- product | mockup | lifestyle | design | content
  width INTEGER, height INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS images_product ON images(product_id, position);

CREATE TABLE IF NOT EXISTS collections (
  id TEXT PRIMARY KEY,
  handle TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  description_html TEXT NOT NULL DEFAULT '',
  rule TEXT NOT NULL DEFAULT '{}',             -- {"tags":["x"],"types":["T-Shirt"]} or {"product_ids":[...]}
  position INTEGER NOT NULL DEFAULT 0,
  published INTEGER NOT NULL DEFAULT 1,
  image_id TEXT,
  seo_title TEXT, seo_description TEXT
);

CREATE TABLE IF NOT EXISTS pages (
  id TEXT PRIMARY KEY,
  handle TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'page',           -- page | post
  title TEXT NOT NULL,
  body_html TEXT NOT NULL DEFAULT '',
  excerpt TEXT,
  image_id TEXT,
  published INTEGER NOT NULL DEFAULT 1,
  seo_title TEXT, seo_description TEXT,
  published_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(kind, handle)
);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  number INTEGER NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending',      -- pending | paid | fulfilling | shipped | delivered | cancelled | refunded | failed | on_hold
  email TEXT,
  name TEXT,
  shipping_address TEXT,                       -- JSON
  items TEXT NOT NULL,                         -- JSON [{variant_id, product_id, title, variant_title, qty, price, pod_*}]
  currency TEXT NOT NULL,
  subtotal INTEGER NOT NULL,
  shipping_total INTEGER NOT NULL DEFAULT 0,
  tax_total INTEGER NOT NULL DEFAULT 0,
  discount_total INTEGER NOT NULL DEFAULT 0,
  total INTEGER NOT NULL,
  shipping_country TEXT,
  shipping_rate TEXT,
  stripe_session_id TEXT UNIQUE,
  stripe_payment_intent TEXT,
  pod_provider TEXT,
  pod_order_id TEXT,
  pod_status TEXT,
  pod_cost INTEGER,
  tracking TEXT NOT NULL DEFAULT '[]',         -- JSON [{carrier, number, url}]
  fulfil_attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  notes TEXT,
  source TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS orders_status ON orders(status, created_at);

CREATE TABLE IF NOT EXISTS customers (
  email TEXT PRIMARY KEY,
  name TEXT,
  accepts_marketing INTEGER NOT NULL DEFAULT 0,
  orders_count INTEGER NOT NULL DEFAULT 0,
  total_spent INTEGER NOT NULL DEFAULT 0,
  country TEXT,
  source TEXT,
  unsubscribe_token TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Business journal: every notable thing the store or the agent does.
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  actor TEXT NOT NULL DEFAULT 'store',         -- store | agent | owner | webhook
  type TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  data TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS events_ts ON events(ts);

-- Long-lived agent memory (notes the agent keeps for itself).
CREATE TABLE IF NOT EXISTS memory (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Actions that need the owner's OK (spend money, contact customers, go live...).
CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  tool TEXT NOT NULL,
  args TEXT NOT NULL DEFAULT '{}',
  summary TEXT NOT NULL,
  reason TEXT,
  cost INTEGER,                                -- estimated spend in minor units, if any
  status TEXT NOT NULL DEFAULT 'pending',      -- pending | approved | rejected | executed | failed
  decided_at TEXT,
  result TEXT
);
CREATE INDEX IF NOT EXISTS approvals_status ON approvals(status, created_at);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS redirects (
  from_path TEXT PRIMARY KEY,
  to_path TEXT NOT NULL
);
