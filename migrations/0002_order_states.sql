-- Order state machine + webhook idempotency (issues #1, #2, #8).
--
-- orders.status values after this migration:
--   pending          checkout session created, not paid
--   checkout_failed  Stripe refused to create the session (never payable)
--   payment_failed   async payment failed (never fulfil)
--   cancelled        session expired / abandoned, or cancelled by the owner
--   paid             paid, not yet sent to print-on-demand
--   submitting       a worker has claimed the order and is creating the POD order (transient)
--   failed           paid, but fulfilment failed: needs attention, retryable
--   on_hold          paid, needs manual action (unmapped items, Printful hold)
--   fulfilling       POD order exists (draft or in production)
--   pod_cancelled    the POD order was cancelled at Printful
--   shipped | delivered | refunded

CREATE TABLE IF NOT EXISTS webhook_events (
  provider TEXT NOT NULL,                      -- stripe | printful
  event_id TEXT NOT NULL,
  received_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (provider, event_id)
);

ALTER TABLE orders ADD COLUMN refunded_total INTEGER NOT NULL DEFAULT 0;

-- 'failed' used to also mean "checkout never created" and "payment failed".
UPDATE orders SET status = 'checkout_failed' WHERE status = 'failed' AND stripe_session_id IS NULL;
UPDATE orders SET status = 'payment_failed' WHERE status = 'failed' AND stripe_payment_intent IS NULL AND last_error = 'payment failed';
