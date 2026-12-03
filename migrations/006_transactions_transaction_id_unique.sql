-- 001_init.sql declares transaction_id UNIQUE, but production was created without it.
-- poll-paypal relies on it (ON CONFLICT (transaction_id) DO NOTHING).
CREATE UNIQUE INDEX IF NOT EXISTS transactions_transaction_id_key ON transactions (transaction_id);
