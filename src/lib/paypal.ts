import type { NormalizedTransaction, Currency, TransactionStatus } from '../types';

/**
 * PayPal REST client: OAuth token, Transaction Search (reporting API) and
 * subscription lookup. Credentials come from PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET.
 *
 * Transaction Search notes:
 *   - max 31 days per request, history up to 3 years back
 *   - new transactions can take up to ~3 hours to appear, so polling uses an
 *     overlapping window and relies on transaction_id idempotency
 */

const BASE = () => process.env.PAYPAL_API_BASE || 'https://api-m.paypal.com';
const MAX_RANGE_MS = 31 * 24 * 60 * 60 * 1000;

export const SUPPORTED_CURRENCIES: Currency[] = ['ILS', 'USD', 'EUR', 'GBP', 'CAD'];

let cachedToken: { value: string; expiresAt: number } | null = null;

export async function getAccessToken(): Promise<string> {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) return cachedToken.value;

  const id = process.env.PAYPAL_CLIENT_ID;
  const secret = process.env.PAYPAL_CLIENT_SECRET;
  if (!id || !secret) throw new Error('PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET are not set');

  const res = await fetch(`${BASE()}/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${id}:${secret}`).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  });
  const json = (await res.json()) as { access_token?: string; expires_in?: number; error_description?: string };
  if (!res.ok || !json.access_token) {
    throw new Error(`PayPal token error: HTTP ${res.status} ${json.error_description ?? ''}`);
  }
  cachedToken = { value: json.access_token, expiresAt: Date.now() + (json.expires_in ?? 3000) * 1000 };
  return cachedToken.value;
}

async function paypalGet<T>(path: string): Promise<T> {
  const token = await getAccessToken();
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`${BASE()}${path}`, { headers: { Authorization: `Bearer ${token}` } });
    if (res.status === 429 && attempt < 4) {
      await new Promise(r => setTimeout(r, attempt * 5000));
      continue;
    }
    const json = (await res.json()) as T & { name?: string; message?: string };
    if (!res.ok) {
      throw new Error(`PayPal GET ${path.split('?')[0]} failed: HTTP ${res.status} ${json.name ?? ''} ${json.message ?? ''}`);
    }
    return json;
  }
}

// ── Transaction Search ──────────────────────────────────────────────────────────

export interface PayPalTransactionDetail {
  transaction_info: {
    transaction_id: string;
    paypal_reference_id?: string;
    /** RP = subscription, TXN = transaction, PAP = pre-approved payment */
    paypal_reference_id_type?: string;
    transaction_event_code: string;
    transaction_initiation_date: string;
    transaction_updated_date?: string;
    transaction_amount: { currency_code: string; value: string };
    fee_amount?: { currency_code: string; value: string };
    /** S success, P pending, D denied, V reversed, F partially refunded */
    transaction_status: string;
    transaction_subject?: string;
    custom_field?: string;
  };
  payer_info?: {
    account_id?: string;
    email_address?: string;
    payer_name?: { given_name?: string; surname?: string; alternate_full_name?: string };
    country_code?: string;
  };
  cart_info?: { item_details?: Array<{ item_name?: string; item_description?: string }> };
}

interface SearchPage {
  transaction_details?: PayPalTransactionDetail[];
  total_pages?: number;
}

const iso = (d: Date) => d.toISOString().slice(0, 19) + 'Z';

/** Fetches all transactions in [start, end), split into 31-day windows and pages. */
export async function searchTransactions(start: Date, end: Date): Promise<PayPalTransactionDetail[]> {
  const all: PayPalTransactionDetail[] = [];
  for (let wStart = start; wStart < end; ) {
    const wEnd = new Date(Math.min(wStart.getTime() + MAX_RANGE_MS, end.getTime()));
    let page = 1;
    let totalPages = 1;
    while (page <= totalPages) {
      const q = new URLSearchParams({
        start_date: iso(wStart),
        end_date: iso(wEnd),
        fields: 'transaction_info,payer_info,cart_info',
        page_size: '500',
        page: String(page),
      });
      const json = await paypalGet<SearchPage>(`/v1/reporting/transactions?${q}`);
      all.push(...(json.transaction_details ?? []));
      totalPages = json.total_pages ?? 1;
      page++;
    }
    wStart = wEnd;
  }
  return all;
}

// ── Subscriptions ───────────────────────────────────────────────────────────────

export interface PayPalSubscription {
  id: string;
  status: 'APPROVAL_PENDING' | 'APPROVED' | 'ACTIVE' | 'SUSPENDED' | 'CANCELLED' | 'EXPIRED';
  billing_info?: { failed_payments_count?: number; last_payment?: { time?: string }; next_billing_time?: string };
  subscriber?: { email_address?: string };
}

export function getSubscription(id: string): Promise<PayPalSubscription> {
  return paypalGet<PayPalSubscription>(`/v1/billing/subscriptions/${encodeURIComponent(id)}`);
}

// ── Webhooks ────────────────────────────────────────────────────────────────────

export async function paypalPost<T>(path: string, body: string): Promise<T> {
  const token = await getAccessToken();
  const res = await fetch(`${BASE()}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body,
  });
  const json = (await res.json()) as T & { name?: string; message?: string };
  if (!res.ok) throw new Error(`PayPal POST ${path} failed: HTTP ${res.status} ${json.name ?? ''} ${json.message ?? ''}`);
  return json;
}

/**
 * Verifies a webhook delivery with PayPal's verify-webhook-signature API.
 * The raw request body is embedded as-is so the signed bytes are not re-serialized.
 */
export async function verifyWebhookSignature(
  headers: Record<string, string | string[] | undefined>,
  rawBody: string,
): Promise<boolean> {
  const webhookId = process.env.PAYPAL_WEBHOOK_ID;
  if (!webhookId) throw new Error('PAYPAL_WEBHOOK_ID is not set');
  const h = (name: string) => {
    const v = headers[name];
    return Array.isArray(v) ? v[0] : v ?? '';
  };
  const body =
    `{"auth_algo":${JSON.stringify(h('paypal-auth-algo'))},` +
    `"cert_url":${JSON.stringify(h('paypal-cert-url'))},` +
    `"transmission_id":${JSON.stringify(h('paypal-transmission-id'))},` +
    `"transmission_sig":${JSON.stringify(h('paypal-transmission-sig'))},` +
    `"transmission_time":${JSON.stringify(h('paypal-transmission-time'))},` +
    `"webhook_id":${JSON.stringify(webhookId)},` +
    `"webhook_event":${rawBody}}`;
  const json = await paypalPost<{ verification_status?: string }>('/v1/notifications/verify-webhook-signature', body);
  return json.verification_status === 'SUCCESS';
}

// ── Classification ──────────────────────────────────────────────────────────────

export type Classification =
  | { kind: 'donation'; tx: NormalizedTransaction }
  | { kind: 'refund'; originalTransactionId: string | null }
  | { kind: 'ignore'; reason: string };

function payerName(d: PayPalTransactionDetail): string {
  const n = d.payer_info?.payer_name;
  if (!n) return '';
  return (n.alternate_full_name || `${n.given_name ?? ''} ${n.surname ?? ''}`).trim();
}

function mapStatus(s: string): TransactionStatus | null {
  switch (s) {
    case 'S': return 'succeeded';
    case 'D': return 'failed';
    case 'V': return 'refunded';
    default: return null; // P (pending) or unknown: wait for a later poll
  }
}

/**
 * Decides what a PayPal transaction means for the donations system.
 *
 *   T0002            subscription payment       -> recurring donation
 *   other T00xx > 0  incoming payment/donation  -> one-time donation (T0013 = Donate button)
 *   T11xx            reversal / refund          -> mark original as refunded
 *   everything else  currency conversions (T02xx), withdrawals (T04xx), fees,
 *                    outgoing payments           -> ignored
 */
export function classify(d: PayPalTransactionDetail): Classification {
  const ti = d.transaction_info;
  const code = ti.transaction_event_code ?? '';
  const amount = Number(ti.transaction_amount?.value ?? 0);

  if (/^T11/.test(code)) {
    return { kind: 'refund', originalTransactionId: ti.paypal_reference_id ?? null };
  }
  if (!/^T00/.test(code)) return { kind: 'ignore', reason: `event ${code.slice(0, 3)}xx` };
  if (amount <= 0) return { kind: 'ignore', reason: 'outgoing payment' };

  const status = mapStatus(ti.transaction_status);
  if (!status) return { kind: 'ignore', reason: `status ${ti.transaction_status} (not final yet)` };

  const currency = ti.transaction_amount.currency_code as Currency;
  if (!SUPPORTED_CURRENCIES.includes(currency)) {
    return { kind: 'ignore', reason: `unsupported currency ${ti.transaction_amount.currency_code}` };
  }

  const email = d.payer_info?.email_address?.trim().toLowerCase();
  if (!email) return { kind: 'ignore', reason: 'no payer email' };

  const isRecurring = code === 'T0002';

  return {
    kind: 'donation',
    tx: {
      transactionId: ti.transaction_id,
      email,
      name: payerName(d),
      amount: amount.toFixed(2),
      currency,
      platform: 'paypal',
      status,
      isRecurring,
      agreementId: isRecurring ? ti.paypal_reference_id ?? null : null,
      transactionDate: new Date(ti.transaction_initiation_date),
      rawPayload: d,
    },
  };
}
