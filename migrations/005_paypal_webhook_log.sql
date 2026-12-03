-- PayPal webhook deliveries, kept apart from webhook_log (Hyp) so the
-- webhook health alert keeps tracking Hyp only.
CREATE TABLE IF NOT EXISTS paypal_webhook_log (
  id SERIAL PRIMARY KEY,
  event_id VARCHAR(100) NOT NULL UNIQUE,
  event_type VARCHAR(100) NOT NULL,
  resource_id VARCHAR(100),
  subscription_id VARCHAR(100),
  verified BOOLEAN NOT NULL DEFAULT FALSE,
  status VARCHAR(20) NOT NULL DEFAULT 'received',
  error_message VARCHAR(500),
  raw_event JSONB NOT NULL,
  received_at TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_paypal_webhook_log_subscription ON paypal_webhook_log(subscription_id) WHERE subscription_id IS NOT NULL;

-- Speeds up PayPal subscription lookups in transactions
CREATE INDEX IF NOT EXISTS idx_transactions_agreement_id ON transactions(agreement_id) WHERE agreement_id IS NOT NULL;
