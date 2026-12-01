import { Router, Request, Response } from 'express';
import { eq } from 'drizzle-orm';
import { db } from '../lib/db';
import { paypalWebhookLog } from '../db/schema';
import { verifyWebhookSignature } from '../lib/paypal';
import { emailForSubscription, subscriptionsByEmail, syncDonorStatus } from '../lib/paypal-subscriptions';

const router = Router();

/**
 * PayPal webhook: POST https://api.cfpeace.org/api/webhook/paypal
 *
 * Every delivery is signature-checked and logged to paypal_webhook_log (kept apart
 * from webhook_log so PayPal traffic never masks a Hyp webhook outage in the
 * health alert).
 *
 * Subscription events (cancelled, suspended, payment failed, payment completed...)
 * immediately re-sync the donor's Active / Pending / Inactive status.
 *
 * Donations themselves are still saved by the poll-paypal job from Transaction
 * Search (single source of truth, no double counting). The sale id logged here
 * lets us confirm it matches the Transaction Search id before also inserting
 * donations straight from webhooks.
 */

interface PayPalWebhookEvent {
  id: string;
  event_type: string;
  resource?: {
    id?: string;
    billing_agreement_id?: string;
    supplementary_data?: { related_ids?: { subscription_id?: string } };
  };
}

function subscriptionIdOf(event: PayPalWebhookEvent): string | null {
  const r = event.resource ?? {};
  if (event.event_type.startsWith('BILLING.SUBSCRIPTION.')) return r.id ?? null;
  return r.billing_agreement_id ?? r.supplementary_data?.related_ids?.subscription_id ?? null;
}

router.post('/paypal', async (req: Request, res: Response) => {
  const rawBody = (req as Request & { rawBody?: string }).rawBody;
  const event = req.body as PayPalWebhookEvent;
  if (!rawBody || !event?.id || !event?.event_type) {
    return res.status(400).send('Bad request');
  }

  let verified = false;
  try {
    verified = await verifyWebhookSignature(req.headers, rawBody);
  } catch (err) {
    console.error('[webhook/paypal] Verification error:', err);
    // Let PayPal retry later
    return res.status(500).send('Verification unavailable');
  }

  const subscriptionId = subscriptionIdOf(event);
  const [logged] = await db
    .insert(paypalWebhookLog)
    .values({
      eventId: event.id,
      eventType: event.event_type,
      resourceId: event.resource?.id ?? null,
      subscriptionId,
      verified,
      status: verified ? 'received' : 'invalid-signature',
      rawEvent: event,
    })
    .onConflictDoNothing({ target: paypalWebhookLog.eventId })
    .returning({ id: paypalWebhookLog.id });

  if (!verified) {
    console.warn(`[webhook/paypal] Invalid signature for event ${event.id} (${event.event_type})`);
    return res.status(400).send('Invalid signature');
  }

  res.status(200).send('OK');

  if (!logged) return; // duplicate delivery, already handled
  handleEvent(logged.id, event, subscriptionId).catch(err =>
    console.error(`[webhook/paypal] Handling error for ${event.id}:`, err),
  );
});

async function handleEvent(logId: number, event: PayPalWebhookEvent, subscriptionId: string | null): Promise<void> {
  const relevant =
    event.event_type.startsWith('BILLING.SUBSCRIPTION.') || event.event_type.startsWith('PAYMENT.SALE.');
  if (!relevant || !subscriptionId) {
    await setStatus(logId, 'logged');
    return;
  }

  try {
    const email = await emailForSubscription(subscriptionId);
    if (!email) {
      await setStatus(logId, 'no-email');
      return;
    }
    const subs = new Set((await subscriptionsByEmail()).get(email) ?? []);
    subs.add(subscriptionId);
    const result = await syncDonorStatus(email, [...subs], { commit: true });
    console.log(`[webhook/paypal] ${event.event_type} -> ${result.outcome}${result.to ? ` (${result.to})` : ''}${result.reason ? ` - ${result.reason}` : ''}`);
    await setStatus(logId, result.outcome === 'skipped' ? 'skipped' : 'processed', result.reason);
  } catch (err) {
    await setStatus(logId, 'error', String(err).slice(0, 500));
    throw err;
  }
}

async function setStatus(id: number, status: string, errorMessage?: string): Promise<void> {
  await db
    .update(paypalWebhookLog)
    .set({ status, errorMessage: errorMessage ?? null })
    .where(eq(paypalWebhookLog.id, id));
}

export default router;
