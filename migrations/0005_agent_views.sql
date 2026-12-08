-- Personal-data-free views for the agent's read-only SQL (issue #7). The agent's query_store
-- can't read orders, customers or settings directly; analytics go through these.
CREATE VIEW IF NOT EXISTS orders_v AS
  SELECT id, number, status, currency, items, subtotal, shipping_total, tax_total, discount_total, total, refunded_total,
         shipping_country, shipping_rate, pod_provider, pod_order_id, pod_status, pod_cost, fulfil_attempts,
         livemode, source, created_at, updated_at
  FROM orders;
CREATE VIEW IF NOT EXISTS customers_v AS
  SELECT accepts_marketing, unsubscribed_at IS NOT NULL AS unsubscribed, orders_count, total_spent, country, source, created_at
  FROM customers;
