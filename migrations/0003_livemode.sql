-- Stripe livemode of the payment (1 live, 0 test). Test-mode orders are kept out of revenue
-- and the customer list, so testing on a store never pollutes its numbers (issue #6).
ALTER TABLE orders ADD COLUMN livemode INTEGER;
