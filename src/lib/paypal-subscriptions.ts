import { and, eq, isNotNull } from 'drizzle-orm';
import { db } from './db';
import { donorMap, transactions } from '../db/schema';
import { updateDonorItem } from './monday';
import { getSubscription, type PayPalSubscription } from './paypal';
import type { DonorStatus } from '../types';

/**
 * Keeps the Monday status of PayPal monthly donors in sync with their PayPal
 * subscription(s):
 *
 *   ACTIVE, no failed payments      -> Active
 *   ACTIVE with failed payments     -> Pending
 *   SUSPENDED / not yet approved    -> Pending
 *   CANCELLED / EXPIRED             -> Inactive
 *
 * A donor with several subscriptions gets the best status among them.
 * Only donors whose donor_map.platform is 'paypal' are touched, so a donor that
 * also gives through Hyp keeps the Hyp-driven status logic.
 */

const MONDAY_LABEL: Record<DonorStatus, 'Active' | 'Pending' | 'Inactive'> = {
  active: 'Active',
  pending: 'Pending',
  inactive: 'Inactive',
};

/**
 * failed_payments_count keeps counting an old failed charge even after later ones went
 * through. The donor is paid up when the last payment covers the cycle before the next one.
 * While a failed charge waits for PayPal's retry, next_billing_time stays in the past.
 */
function isPaidUp(s: PayPalSubscription): boolean {
  const last = s.billing_info?.last_payment?.time;
  const next = s.billing_info?.next_billing_time;
  if (!last || !next || Date.now() - Date.parse(next) > 12 * 36e5) return false;
  return Date.parse(next) - Date.parse(last) <= 33 * 864e5;
}

export function statusFromSubscription(s: PayPalSubscription): DonorStatus {
  switch (s.status) {
    case 'ACTIVE':
      return (s.billing_info?.failed_payments_count ?? 0) > 0 && !isPaidUp(s) ? 'pending' : 'active';
    case 'CANCELLED':
    case 'EXPIRED':
      return 'inactive';
    default:
      return 'pending';
  }
}

const RANK: Record<DonorStatus, number> = { active: 2, pending: 1, inactive: 0 };

export function combineStatuses(list: DonorStatus[]): DonorStatus {
  return list.reduce<DonorStatus>((best, s) => (RANK[s] > RANK[best] ? s : best), 'inactive');
}

/** All PayPal subscription IDs seen in stored transactions, grouped by donor email. */
export async function subscriptionsByEmail(): Promise<Map<string, string[]>> {
  const rows = await db
    .selectDistinct({ email: transactions.email, sub: transactions.agreementId })
    .from(transactions)
    .where(
      and(
        eq(transactions.platform, 'paypal'),
        eq(transactions.isRecurring, true),
        isNotNull(transactions.agreementId),
      ),
    );
  const map = new Map<string, string[]>();
  for (const r of rows) {
    if (!r.sub) continue;
    map.set(r.email, [...(map.get(r.email) ?? []), r.sub]);
  }
  return map;
}

/** Donor email for a subscription: from stored transactions first, then from PayPal. */
export async function emailForSubscription(subscriptionId: string): Promise<string | null> {
  const [row] = await db
    .select({ email: transactions.email })
    .from(transactions)
    .where(and(eq(transactions.platform, 'paypal'), eq(transactions.agreementId, subscriptionId)))
    .limit(1);
  if (row) return row.email;
  const sub = await getSubscription(subscriptionId);
  return sub.subscriber?.email_address?.trim().toLowerCase() ?? null;
}

export interface SyncResult {
  email: string;
  outcome: 'changed' | 'unchanged' | 'skipped';
  from?: string;
  to?: DonorStatus;
  reason?: string;
}

export async function syncDonorStatus(
  email: string,
  subscriptionIds: string[],
  opts: { commit: boolean },
): Promise<SyncResult> {
  const [donor] = await db
    .select()
    .from(donorMap)
    .where(and(eq(donorMap.email, email), eq(donorMap.isRecurring, true)))
    .limit(1);
  if (!donor) return { email, outcome: 'skipped', reason: 'not in donor_map yet' };
  if (donor.platform !== 'paypal') return { email, outcome: 'skipped', reason: `donor platform is ${donor.platform}` };

  const statuses: DonorStatus[] = [];
  for (const id of subscriptionIds) {
    statuses.push(statusFromSubscription(await getSubscription(id)));
  }
  const desired = combineStatuses(statuses);
  if (desired === donor.status) return { email, outcome: 'unchanged', to: desired };

  if (opts.commit) {
    try {
      await updateDonorItem(String(donor.mondayItemId), { status: MONDAY_LABEL[desired] });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : '';
      if (msg.includes('inactive') || msg.includes('inactiveItems')) {
        return { email, outcome: 'skipped', reason: `Monday item ${donor.mondayItemId} deleted/archived` };
      }
      throw err;
    }
    await db.update(donorMap).set({ status: desired, updatedAt: new Date() }).where(eq(donorMap.id, donor.id));
  }
  return { email, outcome: 'changed', from: donor.status, to: desired };
}
