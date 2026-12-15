import 'dotenv/config';
import { db } from '../lib/db';
import { donorMap, syncState, transactions } from '../db/schema';
import { archiveItem, listDonorRows, updateDonorItem, updateOneTimeParentItem, type DonationSubitem, type DonorRow } from '../lib/monday';
import { getDonorTotal } from '../lib/donor-service';
import { ILS_RATES } from '../lib/currency';
import { displayCutoff } from '../lib/display-window';
import { withSyncLock } from '../lib/sync-lock';

/**
 * Archives donation subitems older than the Monday window (see display-window.ts), so
 * the boards stay below Monday's 10,000 items limit. Donor rows are never archived.
 *
 * A succeeded donation is archived only when it is in `transactions`, i.e. counted in
 * Total Donated; one that exists only on Monday stays there. Before a row's subitems
 * are archived, its Total Donated is raised if it is behind the database.
 *
 * SAFETY: dry run by default. Archived subitems can be restored in Monday.
 *
 * Options:
 *   --commit        archive (default: dry run)
 *   --duplicates    also archive extra copies of the same donation inside the window
 *   --limit N       stop after N subitems
 */

const delay = (ms: number) => new Promise(r => setTimeout(r, ms));
const API_DELAY = 300;
const DAY = 864e5;

type Donation = { date: string; amount: number; currency: string };
type Board = 'master' | 'oneTime';

const isSucceeded = (s: DonationSubitem) =>
  !/\| (Failed|Refunded)\b/.test(s.name) && (!s.status || s.status === 'Succeeded');
const daysApart = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / DAY;
const sameDonation = (d: Donation, s: DonationSubitem) =>
  Math.abs(d.amount - Number(s.amount)) < 0.01 && (!s.currency.trim() || d.currency === s.currency.trim().toUpperCase());

export interface Selection {
  old: DonationSubitem[];
  duplicates: DonationSubitem[];
  /** Old, but not in the database: left on the board */
  kept: DonationSubitem[];
}

/** Decides which subitems of a row leave the board. `donations` = the donor's succeeded ones in the DB. */
export function selectSubitems(subitems: DonationSubitem[], donations: Donation[], cutoff: string): Selection {
  const result: Selection = { old: [], duplicates: [], kept: [] };
  const copies = new Map<string, number>();
  for (const s of subitems) {
    if (!s.date) continue;
    if (s.date < cutoff) {
      // Hand-imported history carries the day it was planned for, so match by month as well
      const inDb = donations.some(d => sameDonation(d, s) && (daysApart(d.date, s.date) <= 1 || d.date.slice(0, 7) === s.date.slice(0, 7)));
      (!isSucceeded(s) || inDb ? result.old : result.kept).push(s);
    } else if (isSucceeded(s)) {
      const key = `${s.date}|${Number(s.amount)}|${s.currency.trim().toUpperCase()}`;
      const n = (copies.get(key) ?? 0) + 1;
      copies.set(key, n);
      const real = donations.filter(d => sameDonation(d, s) && daysApart(d.date, s.date) <= 1).length;
      if (real > 0 && n > real) result.duplicates.push(s);
    }
  }
  return result;
}

async function loadDonations(): Promise<{ byEmail: Map<string, Donation[]>; emailByItem: Map<string, string> }> {
  const rows = await db
    .select({ email: transactions.email, date: transactions.transactionDate, amount: transactions.amount, currency: transactions.currency, status: transactions.status })
    .from(transactions);
  const byEmail = new Map<string, Donation[]>();
  for (const r of rows) {
    if (r.status !== 'succeeded') continue;
    const email = r.email.trim().toLowerCase();
    const list = byEmail.get(email) ?? [];
    list.push({ date: r.date.toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' }), amount: Number(r.amount), currency: r.currency });
    byEmail.set(email, list);
  }
  const donors = await db.select({ email: donorMap.email, itemId: donorMap.mondayItemId }).from(donorMap);
  return { byEmail, emailByItem: new Map(donors.map(d => [String(d.itemId), d.email])) };
}

/** Raises Total Donated to the database total. Never lowers it. */
async function refreshTotal(board: Board, row: DonorRow, email: string, commit: boolean): Promise<boolean> {
  if (!(row.currency in ILS_RATES)) return false;
  const total = await getDonorTotal(email, row.currency);
  if (total - Number(row.totalDonated || 0) < 0.5) return false;
  if (commit) {
    if (board === 'master') await updateDonorItem(row.id, { totalDonated: total });
    else await updateOneTimeParentItem(row.id, { totalDonated: total });
  }
  return true;
}

export interface ArchiveOptions {
  commit: boolean;
  duplicates: boolean;
  limit: number;
}

async function archiveUnlocked(opts: ArchiveOptions) {
  const cutoff = displayCutoff();
  console.log(`[archive] ${opts.commit ? 'COMMIT' : 'DRY RUN'} - keeping donations from ${cutoff}${opts.duplicates ? ', archiving duplicates' : ''}`);
  const { byEmail, emailByItem } = await loadDonations();
  const totals = { archived: 0, duplicates: 0, kept: 0, totalsRaised: 0, errors: 0 };

  for (const board of ['master', 'oneTime'] as Board[]) {
    const rows = await listDonorRows(board);
    const before = rows.reduce((n, r) => n + r.subitems.length, 0);
    const count = { old: 0, duplicates: 0, kept: 0 };
    for (const row of rows) {
      const email = (board === 'master' && emailByItem.get(row.id)) || row.email;
      const pick = selectSubitems(row.subitems, byEmail.get(email.trim().toLowerCase()) ?? [], cutoff);
      count.old += pick.old.length;
      count.duplicates += pick.duplicates.length;
      count.kept += pick.kept.length;
      for (const s of pick.kept) console.log(`[archive] Kept ${s.id} on row ${row.id} (${s.date} ${s.amount} ${s.currency}): not in the database`);

      const room = opts.limit - totals.archived;
      const todo = [...pick.old, ...(opts.duplicates ? pick.duplicates : [])].slice(0, Math.max(0, room));
      if (todo.length === 0) continue;
      try {
        if (await refreshTotal(board, row, email, opts.commit)) totals.totalsRaised++;
        for (const s of todo) {
          if (opts.commit) {
            await archiveItem(s.id);
            console.log(`[archive] Archived ${s.id} from row ${row.id} (${s.name})`);
            await delay(API_DELAY);
          }
          totals.archived++;
        }
      } catch (err) {
        totals.errors++;
        console.error(`[archive] Error on row ${row.id}:`, err);
      }
    }
    totals.duplicates += count.duplicates;
    totals.kept += count.kept;
    const after = before - count.old - (opts.duplicates ? count.duplicates : 0);
    console.log(`[archive] ${board}: ${rows.length} rows, ${before} subitems -> ${after} (old ${count.old}, duplicates in window ${count.duplicates}, kept ${count.kept})`);
  }

  if (opts.commit) {
    const state = { lastRun: new Date(), status: totals.errors ? 'partial' : 'ok', details: { cutoff, ...totals } };
    await db
      .insert(syncState)
      .values({ operation: 'archive-old-subitems', ...state })
      .onConflictDoUpdate({ target: syncState.operation, set: state });
  }
  return totals;
}

/** Waits up to 15 minutes for a running reconcile. The dry run only reads, so it takes no lock. */
export async function runArchiveOldSubitems(opts: ArchiveOptions) {
  if (!opts.commit) return archiveUnlocked(opts);
  for (let i = 0; i < 30; i++) {
    const result = await withSyncLock(() => archiveUnlocked(opts));
    if (result) return result;
    await delay(30_000);
  }
  throw new Error('another sync job kept the lock for 15 minutes');
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  const i = argv.indexOf('--limit');
  const limit = i >= 0 ? Number(argv[i + 1]) : Infinity;
  if (!(limit > 0)) {
    console.error('[archive] --limit needs a positive number');
    process.exit(1);
  }
  runArchiveOldSubitems({ commit: argv.includes('--commit'), duplicates: argv.includes('--duplicates'), limit })
    .then(r => {
      console.log('[archive] Result:', r);
      process.exit(r.errors ? 1 : 0);
    })
    .catch(err => {
      console.error('[archive] Fatal:', err);
      process.exit(1);
    });
}
