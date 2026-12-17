import 'dotenv/config';
import { readFileSync } from 'fs';
import { eq, inArray } from 'drizzle-orm';
import { db } from '../lib/db';
import { transactions, syncState, donorMap } from '../db/schema';
import { searchTransactions, classify, type PayPalTransactionDetail } from '../lib/paypal';
import { resolveSubscriberEmail } from '../lib/email-change';
import type { NormalizedTransaction } from '../types';

/**
 * Polls PayPal Transaction Search and saves donations to the transactions table
 * (platform = 'paypal'). From there the existing reconcile-donors job syncs them
 * to Monday exactly like Hyp donations.
 *
 * SAFETY: runs as a DRY RUN by default (reads only, prints what it would do).
 * Pass --commit to actually write. Anything written is picked up by
 * reconcile-donors and pushed to Monday on its next run.
 *
 * Options:
 *   --commit             write to the database (default: dry run)
 *   --days N             look back N days (default 3; overlaps the ~3h PayPal delay)
 *   --from YYYY-MM-DD    explicit range start (backfill)
 *   --to   YYYY-MM-DD    explicit range end (default: now)
 *   --from-file PATH     read saved PayPal transactions ({ details: [...] }) instead of the
 *                        API, which only goes 3 years back
 *   --skip-monday        save rows as already reconciled (monday_tx_item_id = 0),
 *                        so history is stored for stats without creating Monday items
 */

interface Options {
  commit: boolean;
  start: Date;
  end: Date;
  skipMonday: boolean;
  fromFile?: string;
}

function parseArgs(argv: string[]): Options {
  const get = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const end = get('--to') ? new Date(`${get('--to')}T23:59:59Z`) : new Date();
  const days = Number(get('--days') ?? 3);
  const start = get('--from') ? new Date(`${get('--from')}T00:00:00Z`) : new Date(end.getTime() - days * 864e5);
  if (isNaN(start.getTime()) || isNaN(end.getTime()) || start >= end) throw new Error('Invalid date range');
  return { commit: argv.includes('--commit'), start, end, skipMonday: argv.includes('--skip-monday'), fromFile: get('--from-file') };
}

const maskEmail = (e: string) => e.replace(/^(.).*?(@.*)$/, '$1***$2');

export async function runPollPayPal(opts: Options): Promise<{ fetched: number; saved: number; skipped: number; refunded: number; errors: number }> {
  const mode = opts.commit ? 'COMMIT' : 'DRY RUN';
  console.log(`[poll-paypal] ${mode} ${opts.start.toISOString()} -> ${opts.end.toISOString()}${opts.skipMonday ? ' (skip Monday)' : ''}`);

  let details: PayPalTransactionDetail[];
  try {
    details = opts.fromFile
      ? JSON.parse(readFileSync(opts.fromFile, 'utf8')).details
      : await searchTransactions(opts.start, opts.end);
  } catch (err) {
    console.error('[poll-paypal] Failed to fetch from PayPal:', err);
    if (opts.commit) await updateSyncState('poll-paypal', 'error', { error: String(err) });
    return { fetched: 0, saved: 0, skipped: 0, refunded: 0, errors: 1 };
  }
  console.log(`[poll-paypal] Fetched ${details.length} PayPal transaction(s)`);

  const donations: NormalizedTransaction[] = [];
  const refunds: string[] = [];
  const ignored: Record<string, number> = {};
  for (const d of details) {
    const c = classify(d);
    if (c.kind === 'donation') donations.push(c.tx);
    else if (c.kind === 'refund') { if (c.originalTransactionId) refunds.push(c.originalTransactionId); }
    else ignored[c.reason] = (ignored[c.reason] ?? 0) + 1;
  }

  // Which donations are already stored (idempotency)
  const existingIds = new Set<string>();
  const ids = donations.map(t => t.transactionId);
  for (let i = 0; i < ids.length; i += 500) {
    const rows = await db
      .select({ id: transactions.transactionId })
      .from(transactions)
      .where(inArray(transactions.transactionId, ids.slice(i, i + 500)));
    rows.forEach(r => existingIds.add(r.id));
  }
  const fresh = donations.filter(t => !existingIds.has(t.transactionId));

  if (!opts.commit) {
    await printDryRunSummary(donations, fresh, refunds, ignored);
    return { fetched: details.length, saved: 0, skipped: donations.length - fresh.length, refunded: 0, errors: 0 };
  }

  let saved = 0;
  let errors = 0;
  for (const tx of fresh) {
    try {
      const email = await resolveSubscriberEmail(tx);
      await db.insert(transactions).values({
        transactionId: tx.transactionId,
        email,
        name: tx.name || null,
        amount: tx.amount,
        currency: tx.currency,
        platform: tx.platform,
        status: tx.status,
        isRecurring: tx.isRecurring,
        agreementId: tx.agreementId,
        transactionDate: tx.transactionDate,
        rawPayload: tx.rawPayload,
        ...(opts.skipMonday ? { mondayTxItemId: 0 } : {}),
      }).onConflictDoNothing({ target: transactions.transactionId });
      console.log(`[poll-paypal] Saved ${tx.transactionId} (${tx.isRecurring ? 'recurring' : 'one-time'}, ${tx.currency} ${tx.amount}, status=${tx.status}, email=${maskEmail(email)})`);
      saved++;
    } catch (err) {
      console.error(`[poll-paypal] Error saving ${tx.transactionId}:`, err);
      errors++;
    }
  }

  let refunded = 0;
  for (const originalId of refunds) {
    try {
      const updated = await db
        .update(transactions)
        .set({ status: 'refunded' })
        .where(eq(transactions.transactionId, originalId))
        .returning({ id: transactions.id });
      if (updated.length) {
        refunded++;
        console.log(`[poll-paypal] Marked ${originalId} as refunded`);
      }
    } catch (err) {
      console.error(`[poll-paypal] Error marking refund for ${originalId}:`, err);
      errors++;
    }
  }

  const skipped = donations.length - fresh.length;
  await updateSyncState('poll-paypal', errors === 0 ? 'ok' : 'partial', {
    from: opts.start.toISOString(),
    to: opts.end.toISOString(),
    fetched: details.length,
    saved,
    skipped,
    refunded,
    errors,
  });
  console.log(`[poll-paypal] Done - saved: ${saved}, skipped: ${skipped}, refunded: ${refunded}, errors: ${errors}`);
  return { fetched: details.length, saved, skipped, refunded, errors };
}

async function printDryRunSummary(
  donations: NormalizedTransaction[],
  fresh: NormalizedTransaction[],
  refunds: string[],
  ignored: Record<string, number>,
): Promise<void> {
  const group = (list: NormalizedTransaction[]) => {
    const out: Record<string, { count: number; total: number }> = {};
    for (const t of list) {
      const k = `${t.isRecurring ? 'recurring' : 'one-time '} ${t.currency} ${t.status}`;
      out[k] ??= { count: 0, total: 0 };
      out[k].count++;
      out[k].total = Math.round((out[k].total + Number(t.amount)) * 100) / 100;
    }
    return out;
  };

  console.log(`\n[dry-run] Donations found: ${donations.length} (new: ${fresh.length}, already in DB: ${donations.length - fresh.length})`);
  console.table(group(donations));
  console.log('[dry-run] Ignored (not donations):', ignored);
  console.log('[dry-run] Refunds/reversals referencing a transaction:', refunds.length);

  const emails = [...new Set(donations.map(t => t.email))];
  const subs = new Set(donations.filter(t => t.isRecurring).map(t => t.agreementId));
  let knownDonors = 0;
  for (let i = 0; i < emails.length; i += 500) {
    const rows = await db.select({ email: donorMap.email }).from(donorMap).where(inArray(donorMap.email, emails.slice(i, i + 500)));
    knownDonors += rows.length;
  }
  console.log(`[dry-run] Distinct donors: ${emails.length}, distinct subscriptions: ${subs.size}`);
  console.log(`[dry-run] Donors whose email already exists in donor_map (e.g. also donate via Hyp): ${knownDonors}`);
  console.log('[dry-run] Sample of new rows:');
  for (const t of fresh.slice(0, 5)) {
    console.log(`  ${t.transactionDate.toISOString().slice(0, 10)} ${t.isRecurring ? 'recurring' : 'one-time '} ${t.currency} ${t.amount} ${t.status} ${maskEmail(t.email)}${t.agreementId ? ` sub=${t.agreementId.slice(0, 4)}...` : ''}`);
  }
  console.log('\n[dry-run] Nothing was written. Re-run with --commit to save.');
}

async function updateSyncState(operation: string, status: string, details: object): Promise<void> {
  await db
    .insert(syncState)
    .values({ operation, lastRun: new Date(), status, details })
    .onConflictDoUpdate({
      target: syncState.operation,
      set: { lastRun: new Date(), status, details },
    });
}

// Allow running directly: `npm run job:poll-paypal -- [--commit] [--days N]`
if (require.main === module) {
  runPollPayPal(parseArgs(process.argv.slice(2)))
    .then(result => {
      console.log('[poll-paypal] Result:', result);
      process.exit(0);
    })
    .catch(err => {
      console.error('[poll-paypal] Fatal:', err);
      process.exit(1);
    });
}
