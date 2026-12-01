import 'dotenv/config';
import { db } from '../lib/db';
import { syncState } from '../db/schema';
import { searchTransactions, getSubscription } from '../lib/paypal';
import {
  subscriptionsByEmail,
  syncDonorStatus,
  statusFromSubscription,
  combineStatuses,
} from '../lib/paypal-subscriptions';
import type { DonorStatus } from '../types';

/**
 * Daily job: checks every PayPal subscription and updates the donor's status
 * (Active / Pending / Inactive) in donor_map and Monday.
 *
 * SAFETY: dry run by default. Pass --commit to write.
 *
 * Options:
 *   --commit           write changes to the database and Monday
 *   --sample-days N    dry-run report built straight from PayPal (last N days of
 *                      subscription payments), useful before PayPal donors exist in the DB
 */

const delay = (ms: number) => new Promise(r => setTimeout(r, ms));
const API_DELAY = 1500;
const maskEmail = (e: string) => e.replace(/^(.).*?(@.*)$/, '$1***$2');

async function sampleReport(days: number): Promise<void> {
  const end = new Date();
  const details = await searchTransactions(new Date(end.getTime() - days * 864e5), end);
  const byEmail = new Map<string, Set<string>>();
  for (const d of details) {
    const ti = d.transaction_info;
    const email = d.payer_info?.email_address?.toLowerCase();
    if (ti.transaction_event_code !== 'T0002' || !email || !ti.paypal_reference_id) continue;
    byEmail.set(email, (byEmail.get(email) ?? new Set()).add(ti.paypal_reference_id));
  }

  const subStatus: Record<string, number> = {};
  const donorStatus: Record<DonorStatus, number> = { active: 0, pending: 0, inactive: 0 };
  const examples: string[] = [];
  for (const [email, subs] of byEmail) {
    const statuses: DonorStatus[] = [];
    for (const id of subs) {
      const s = await getSubscription(id);
      const key = `${s.status}${(s.billing_info?.failed_payments_count ?? 0) > 0 ? ' (failed payments)' : ''}`;
      subStatus[key] = (subStatus[key] ?? 0) + 1;
      statuses.push(statusFromSubscription(s));
    }
    const st = combineStatuses(statuses);
    donorStatus[st]++;
    if (st !== 'active' && examples.length < 8) examples.push(`  ${maskEmail(email)} -> ${st}`);
  }
  console.log(`[sync-paypal-subs] Sample (last ${days} days): ${byEmail.size} donor(s) with subscription payments`);
  console.log('[sync-paypal-subs] Subscription statuses:', subStatus);
  console.log('[sync-paypal-subs] Resulting donor status:', donorStatus);
  if (examples.length) console.log('[sync-paypal-subs] Non-active examples:\n' + examples.join('\n'));
  console.log('[sync-paypal-subs] Sample mode never writes.');
}

export async function runSyncPayPalSubscriptions(opts: { commit: boolean }): Promise<{
  checked: number;
  changed: number;
  skipped: number;
  errors: number;
}> {
  const map = await subscriptionsByEmail();
  console.log(`[sync-paypal-subs] ${opts.commit ? 'COMMIT' : 'DRY RUN'} - ${map.size} donor(s) with PayPal subscriptions`);

  let changed = 0;
  let skipped = 0;
  let errors = 0;
  for (const [email, subs] of map) {
    try {
      const r = await syncDonorStatus(email, subs, opts);
      if (r.outcome === 'changed') {
        changed++;
        console.log(`[sync-paypal-subs] ${opts.commit ? 'Updated' : 'Would update'} ${maskEmail(email)}: ${r.from} -> ${r.to}`);
        if (opts.commit) await delay(API_DELAY);
      } else if (r.outcome === 'skipped') {
        skipped++;
      }
    } catch (err) {
      console.error(`[sync-paypal-subs] Error for ${maskEmail(email)}:`, err);
      errors++;
    }
  }

  if (opts.commit) {
    const details = { checked: map.size, changed, skipped, errors };
    await db
      .insert(syncState)
      .values({ operation: 'sync-paypal-subscriptions', lastRun: new Date(), status: errors ? 'partial' : 'ok', details })
      .onConflictDoUpdate({
        target: syncState.operation,
        set: { lastRun: new Date(), status: errors ? 'partial' : 'ok', details },
      });
  }
  return { checked: map.size, changed, skipped, errors };
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  const i = argv.indexOf('--sample-days');
  const run = i >= 0
    ? sampleReport(Number(argv[i + 1] ?? 31))
    : runSyncPayPalSubscriptions({ commit: argv.includes('--commit') }).then(r => console.log('[sync-paypal-subs] Result:', r));
  run
    .then(() => process.exit(0))
    .catch(err => {
      console.error('[sync-paypal-subs] Fatal:', err);
      process.exit(1);
    });
}
