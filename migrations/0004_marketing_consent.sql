-- Marketing consent that survives re-imports (issue #11).
-- unsubscribed_at: once set, imports never turn marketing back on; only a fresh opt-in does.
-- confirm_sent_at: newsletter double opt-in, at most one confirmation email a day per address.
ALTER TABLE customers ADD COLUMN unsubscribed_at TEXT;
ALTER TABLE customers ADD COLUMN confirm_sent_at TEXT;
UPDATE customers SET unsubscribe_token = 'u_' || lower(hex(randomblob(10))) WHERE unsubscribe_token IS NULL OR unsubscribe_token = '';
