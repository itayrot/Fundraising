import 'dotenv/config';
import { db } from '../src/lib/db';
import { donorMap } from '../src/db/schema';
import {
  listBoardItems,
  getDonationSubitems,
  createDonationSubitem,
  archiveItem,
  updateDonorItem,
  updateOneTimeParentItem,
  type BoardItemSummary,
} from '../src/lib/monday';
import { moveOneTimeRowsToMaster, getDonorTotal, getDonorPlatforms } from '../src/lib/donor-service';

/**
 * One-off clean-up so every donor has exactly one row across Monday.
 *
 *   1. Donors with a Monthly row that also have One-time row(s): the One-time
 *      history is copied to the Monthly row as subitems, the One-time row(s) archived.
 *   2. Donors with several One-time rows: merged into their oldest row.
 *   3. --refresh-totals: recomputes Total Donated (all donations, converted to the
 *      row's currency) and Platform on every row.
 *
 * Archived rows can be restored from the board archive in Monday.
 *
 *   npx tsx scripts/merge-donor-rows.ts                     # dry run (report only)
 *   npx tsx scripts/merge-donor-rows.ts --commit            # merge rows
 *   npx tsx scripts/merge-donor-rows.ts --commit --refresh-totals
 */

const COMMIT = process.argv.includes('--commit');
const REFRESH = process.argv.includes('--refresh-totals');
const delay = (ms: number) => new Promise(r => setTimeout(r, ms));
const API_DELAY = 400;
const mask = (e: string) => e.replace(/^(.).*?(@.*)$/, '$1***$2');
const currencyByEmail = new Map<string, string>();

async function main() {
  console.log(`[merge-rows] ${COMMIT ? 'COMMIT' : 'DRY RUN'}${REFRESH ? ' + refresh totals' : ''}`);

  const [masterItems, oneTimeItems, donors] = await Promise.all([
    listBoardItems('master'),
    listBoardItems('oneTime'),
    db.select().from(donorMap),
  ]);
  console.log(`[merge-rows] Monthly board: ${masterItems.length} rows, One-time board: ${oneTimeItems.length} rows, donor_map: ${donors.length}`);

  // Monthly row per email: donor_map is authoritative when its item still exists on the board
  for (const d of donors) currencyByEmail.set(d.email, d.currency);
  const masterIds = new Set(masterItems.map(i => i.id));
  const masterByEmail = new Map<string, string>();
  for (const d of donors) if (masterIds.has(String(d.mondayItemId))) masterByEmail.set(d.email, String(d.mondayItemId));
  for (const i of masterItems) if (i.email && !masterByEmail.has(i.email)) masterByEmail.set(i.email, i.id);

  const masterDupes = countDuplicates(masterItems);
  const groups = new Map<string, BoardItemSummary[]>();
  let noEmail = 0;
  for (const i of oneTimeItems) {
    if (!i.email) { noEmail++; continue; }
    groups.set(i.email, [...(groups.get(i.email) ?? []), i]);
  }

  const toMaster = [...groups].filter(([email]) => masterByEmail.has(email));
  const oneTimeDupes = [...groups].filter(([email, rows]) => !masterByEmail.has(email) && rows.length > 1);

  console.log('\n[merge-rows] Plan:');
  console.log(`  Donors with Monthly + One-time rows -> move to Monthly: ${toMaster.length} donor(s), ${toMaster.reduce((n, [, r]) => n + r.length, 0)} One-time row(s) archived`);
  console.log(`  Donors with several One-time rows -> merge into oldest: ${oneTimeDupes.length} donor(s), ${oneTimeDupes.reduce((n, [, r]) => n + r.length - 1, 0)} row(s) archived`);
  console.log(`  Legacy One-time rows without subitems among them: ${[...toMaster, ...oneTimeDupes].flatMap(([, r]) => r).filter(r => r.subitemCount === 0).length}`);
  console.log(`  One-time rows without an email (left as is): ${noEmail}`);
  console.log(`  Emails with several Monthly rows (report only, not changed): ${masterDupes}`);
  const after = groups.size - toMaster.length;
  console.log(`  Result: One-time board ${oneTimeItems.length} -> ~${after + noEmail} rows, Monthly board unchanged (${masterItems.length})`);
  for (const [email, rows] of toMaster.slice(0, 3)) console.log(`    e.g. ${mask(email)}: ${rows.length} One-time row(s) -> Monthly`);
  for (const [email, rows] of oneTimeDupes.slice(0, 3)) console.log(`    e.g. ${mask(email)}: ${rows.length} One-time rows -> 1`);

  if (!COMMIT) {
    console.log('\n[merge-rows] Dry run - nothing changed. Re-run with --commit.');
    return;
  }

  let errors = 0;
  for (const [email, rows] of toMaster) {
    try {
      await moveOneTimeRowsToMaster(email, masterByEmail.get(email)!, rows.map(r => r.id));
      await refreshMaster(email, masterByEmail.get(email)!);
      await delay(API_DELAY);
    } catch (err) {
      errors++;
      console.error(`[merge-rows] Error moving ${mask(email)}:`, err);
    }
  }

  for (const [email, rows] of oneTimeDupes) {
    try {
      const [keeper, ...others] = [...rows].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      if (keeper.subitemCount === 0) await legacyRowToSubitem(keeper.id, keeper);
      for (const other of others) {
        const subs = await getDonationSubitems(other.id);
        if (subs.length === 0) await legacyRowToSubitem(keeper.id, other);
        for (const s of subs) {
          await createDonationSubitem(keeper.id, { date: s.date, amount: s.amount, currency: s.currency, status: s.status || 'Succeeded' });
        }
        await archiveItem(other.id);
      }
      await refreshOneTime(email, keeper.id, keeper.currency);
      console.log(`[merge-rows] Merged ${rows.length} One-time rows of ${mask(email)} into ${keeper.id}`);
      await delay(API_DELAY);
    } catch (err) {
      errors++;
      console.error(`[merge-rows] Error merging ${mask(email)}:`, err);
    }
  }

  if (REFRESH) {
    const handled = new Set([...toMaster, ...oneTimeDupes].map(([e]) => e));
    console.log('[merge-rows] Refreshing Total Donated / Platform on all rows...');
    for (const [email, id] of masterByEmail) {
      if (handled.has(email)) continue;
      try { await refreshMaster(email, id); await delay(API_DELAY); } catch (err) { errors++; console.error(`[merge-rows] Refresh error ${mask(email)}:`, err); }
    }
    for (const [email, rows] of groups) {
      if (handled.has(email)) continue;
      try { await refreshOneTime(email, rows[0].id, rows[0].currency); await delay(API_DELAY); } catch (err) { errors++; console.error(`[merge-rows] Refresh error ${mask(email)}:`, err); }
    }
  }

  console.log(`[merge-rows] Done, errors: ${errors}`);
}

function countDuplicates(items: BoardItemSummary[]): number {
  const seen = new Map<string, number>();
  for (const i of items) if (i.email) seen.set(i.email, (seen.get(i.email) ?? 0) + 1);
  return [...seen.values()].filter(n => n > 1).length;
}

async function legacyRowToSubitem(targetId: string, row: BoardItemSummary): Promise<void> {
  if (!row.date || !row.amount) return;
  await createDonationSubitem(targetId, { date: row.date, amount: row.amount, currency: row.currency || 'ILS', status: 'Succeeded', kind: 'One-time' });
}

async function refreshMaster(email: string, itemId: string): Promise<void> {
  const currency = currencyByEmail.get(email) ?? 'ILS';
  const total = await getDonorTotal(email, currency);
  const platform = await getDonorPlatforms(email);
  await updateDonorItem(itemId, { ...(total > 0 ? { totalDonated: total } : {}), ...(platform ? { platform } : {}) });
}

async function refreshOneTime(email: string, itemId: string, currency: string): Promise<void> {
  const total = await getDonorTotal(email, currency || 'ILS');
  const platform = await getDonorPlatforms(email);
  await updateOneTimeParentItem(itemId, { ...(total > 0 ? { totalDonated: total } : {}), ...(platform ? { platform } : {}) });
}

main()
  .then(() => process.exit(0))
  .catch(err => {
    console.error('[merge-rows] Fatal:', err);
    process.exit(1);
  });
