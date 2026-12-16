import 'dotenv/config';
import { paypalPost, getAccessToken } from '../src/lib/paypal';

/**
 * Registers the PayPal webhook for this app (one-time setup).
 *
 *   npx tsx scripts/register-paypal-webhook.ts            # show what exists / would be created
 *   npx tsx scripts/register-paypal-webhook.ts --commit   # create it
 *
 * Then put the printed id in .env as PAYPAL_WEBHOOK_ID.
 */

const URL = process.env.PAYPAL_WEBHOOK_URL || 'https://api.cfpeace.org/api/webhook/paypal';
const EVENTS = [
  'BILLING.SUBSCRIPTION.ACTIVATED',
  'BILLING.SUBSCRIPTION.RE-ACTIVATED',
  'BILLING.SUBSCRIPTION.SUSPENDED',
  'BILLING.SUBSCRIPTION.CANCELLED',
  'BILLING.SUBSCRIPTION.EXPIRED',
  'BILLING.SUBSCRIPTION.PAYMENT.FAILED',
  'PAYMENT.SALE.COMPLETED',
  'PAYMENT.SALE.REFUNDED',
  'PAYMENT.SALE.REVERSED',
  'PAYMENT.CAPTURE.COMPLETED',
  'PAYMENT.CAPTURE.REFUNDED',
];

async function main() {
  const base = process.env.PAYPAL_API_BASE || 'https://api-m.paypal.com';
  const res = await fetch(`${base}/v1/notifications/webhooks`, {
    headers: { Authorization: `Bearer ${await getAccessToken()}` },
  });
  const { webhooks = [] } = (await res.json()) as { webhooks?: Array<{ id: string; url: string }> };
  const existing = webhooks.find(w => w.url === URL);
  if (existing) {
    console.log(`Webhook already registered for ${URL}: id=${existing.id}`);
    return;
  }
  if (!process.argv.includes('--commit')) {
    console.log(`No webhook for ${URL} yet. Would register ${EVENTS.length} event types. Re-run with --commit.`);
    return;
  }
  const created = await paypalPost<{ id: string }>(
    '/v1/notifications/webhooks',
    JSON.stringify({ url: URL, event_types: EVENTS.map(name => ({ name })) }),
  );
  console.log(`Created webhook id=${created.id}\nAdd to .env: PAYPAL_WEBHOOK_ID=${created.id}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
