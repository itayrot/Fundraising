import { eq, min, max, and, isNotNull } from 'drizzle-orm';
import { db } from './db';
import { donorMap, transactions } from '../db/schema';
import {
  createDonorItem,
  updateDonorItem,
  updateOneTimeParentItem,
  createDonationSubitem,
  findOneTimeDonorByEmail,
  createOneTimeDonorParentItem,
  getDonationSubitems,
  getOneTimeRowFields,
  archiveItem,
  findDonorByEmail,
  getMasterRowLabels,
} from './monday';
import { convert, round2, platformLabel, singlePlatformLabel, ILS_RATES } from './currency';
import { displayCutoff } from './display-window';
import type { NormalizedTransaction } from '../types';

/**
 * One row per donor across Monday:
 *   - A donor who has ever given monthly lives on the Monthly (master) board.
 *     All their donations, monthly and one-time, are subitems there and count
 *     towards Total Donated.
 *   - A donor who only ever gave one-time donations lives on the One-time board.
 *   - When a one-time donor starts giving monthly, their One-time row is moved:
 *     its subitems are copied to the new Monthly row and the old row is archived.
 */

function dateString(d: Date): string {
  // Use Israel timezone so dates match Hyp's local transaction date
  return d.toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' }); // YYYY-MM-DD
}

const kindLabel = (tx: Pick<NormalizedTransaction, 'platform' | 'isRecurring'>) =>
  `${singlePlatformLabel(tx.platform)} ${tx.isRecurring ? 'Monthly' : 'One-time'}`;

const subitemStatus = (status: NormalizedTransaction['status']) =>
  status === 'succeeded' ? 'Succeeded' : status === 'failed' ? 'Failed' : 'Refunded';

/** Logs a donation under its donor's row, unless it is older than what Monday shows. */
async function logDonation(rowId: string, donation: Parameters<typeof createDonationSubitem>[1]): Promise<void> {
  if (donation.date >= displayCutoff()) await createDonationSubitem(rowId, donation);
}

/**
 * True when the donor has a newer succeeded donation, so this one (e.g. loaded from
 * history) must not overwrite the row's latest date, amount and status.
 */
async function isHistorical(tx: NormalizedTransaction, isRecurring?: boolean): Promise<boolean> {
  const { last } = await getDonorDates(tx.email, isRecurring);
  return last !== null && dateString(tx.transactionDate) < last;
}

/**
 * Only a charge from the last 45 days (one monthly cycle and a margin) says something
 * about a donor's current status. Older ones (history load, email resolved late) must
 * not turn an Inactive donor back to Active or Pending.
 */
const STATUS_MAX_AGE_DAYS = 45;
const affectsStatus = (chargeDate: string) => Date.now() - Date.parse(chargeDate) <= STATUS_MAX_AGE_DAYS * 864e5;

/** First/last succeeded donation dates, optionally scoped to recurring or one-time. */
async function getDonorDates(email: string, isRecurring?: boolean): Promise<{ first: string | null; last: string | null }> {
  const conditions = [eq(transactions.email, email), eq(transactions.status, 'succeeded')];
  if (isRecurring !== undefined) conditions.push(eq(transactions.isRecurring, isRecurring));
  const [result] = await db
    .select({ first: min(transactions.transactionDate), last: max(transactions.transactionDate) })
    .from(transactions)
    .where(and(...conditions));
  return {
    first: result?.first ? dateString(result.first) : null,
    last: result?.last ? dateString(result.last) : null,
  };
}

/**
 * Total of ALL succeeded donations (monthly + one-time, every platform), expressed
 * in `currency`. Donations in other currencies are converted with the same fixed
 * rates as the Monday "in ILS" formulas.
 */
export async function getDonorTotal(email: string, currency: string): Promise<number> {
  const rows = await db
    .select({ amount: transactions.amount, currency: transactions.currency })
    .from(transactions)
    .where(and(eq(transactions.email, email), eq(transactions.status, 'succeeded')));
  const total = rows.reduce((sum, r) => sum + convert(Number(r.amount), r.currency, currency), 0);
  // Hand-imported history that is not in `transactions` (see computeHistoryTotal)
  const [donor] = await db
    .select({ historyTotal: donorMap.historyTotal, currency: donorMap.currency })
    .from(donorMap)
    .where(and(eq(donorMap.email, email), isNotNull(donorMap.historyTotal)))
    .limit(1);
  const history = donor?.historyTotal ? convert(Number(donor.historyTotal), donor.currency, currency) : 0;
  return round2(total + history);
}

// ── Hand-imported history on Monday rows ─────────────────────────────────────
// Some Monthly rows were imported by hand with their past donations as subitems,
// including PayPal donations that the PayPal history load also brings in.

type HistoryItem = { month: string; amount: number; currency: string };
const importedPools = new Map<string, HistoryItem[]>();

/** Takes one item with the same month and amount out of `pool`. */
function takeMatch(pool: HistoryItem[], month: string, amount: number): boolean {
  const i = pool.findIndex(p => p.month === month && Math.abs(p.amount - amount) < 0.01);
  if (i < 0) return false;
  pool.splice(i, 1);
  return true;
}

/**
 * Succeeded subitems of a row that did not come from this integration: not written
 * by the PayPal sync and not matched by one of the donor's Hyp transactions.
 */
async function loadImportedSubitems(rowId: string, email: string): Promise<HistoryItem[]> {
  const subs = await getDonationSubitems(rowId);
  const pool = subs
    .filter(
      s =>
        !s.name.includes('PayPal') &&
        !/\| (Failed|Refunded)\b/.test(s.name) &&
        s.date &&
        Number(s.amount) > 0 &&
        (!s.status || s.status === 'Succeeded'),
    )
    .map(s => ({ month: s.date.slice(0, 7), amount: Number(s.amount), currency: s.currency.trim().toUpperCase() }));
  const hyp = await db
    .select({ date: transactions.transactionDate, amount: transactions.amount })
    .from(transactions)
    .where(and(eq(transactions.email, email), eq(transactions.platform, 'hyp'), eq(transactions.status, 'succeeded')));
  for (const h of hyp) takeMatch(pool, dateString(h.date).slice(0, 7), Number(h.amount));
  return pool;
}

/**
 * True when this PayPal donation already sits on the row as an imported subitem
 * (same month and amount). Each imported subitem covers one donation, per process.
 */
async function alreadyImported(rowId: string, tx: NormalizedTransaction): Promise<boolean> {
  if (tx.platform !== 'paypal' || tx.status !== 'succeeded') return false;
  let pool = importedPools.get(rowId);
  if (!pool) {
    pool = await loadImportedSubitems(rowId, tx.email);
    importedPools.set(rowId, pool);
  }
  return takeMatch(pool, dateString(tx.transactionDate).slice(0, 7), Number(tx.amount));
}

/**
 * Sum of a Monthly row's imported subitems that are in no transaction in the DB (Hyp or
 * PayPal), in `currency`. A subitem with the month and amount of a DB donation is a copy
 * of it, not extra history. Run after the PayPal history is in `transactions`.
 */
export async function computeHistoryTotal(rowId: string, email: string, currency: string): Promise<number> {
  const pool = await loadImportedSubitems(rowId, email);
  const known = await db
    .select({ date: transactions.transactionDate, amount: transactions.amount })
    .from(transactions)
    .where(and(eq(transactions.email, email), eq(transactions.status, 'succeeded')));
  const history = pool.filter(
    p => !known.some(k => dateString(k.date).slice(0, 7) === p.month && Math.abs(Number(k.amount) - p.amount) < 0.01),
  );
  return round2(history.reduce((sum, p) => sum + convert(p.amount, p.currency in ILS_RATES ? p.currency : currency, currency), 0));
}

/** "Hyp", "PayPal" or "Hyp + PayPal" based on all of the donor's transactions. */
export async function getDonorPlatforms(email: string): Promise<string> {
  const rows = await db
    .selectDistinct({ platform: transactions.platform })
    .from(transactions)
    .where(eq(transactions.email, email));
  return platformLabel(rows.map(r => r.platform));
}

/**
 * The donor's Monthly row. donor_map also holds old entries of one-time donors
 * (isRecurring = false); those point at One-time board rows, not at a Monthly row.
 */
async function getMasterDonor(email: string) {
  const [donor] = await db
    .select()
    .from(donorMap)
    .where(and(eq(donorMap.email, email), eq(donorMap.isRecurring, true)))
    .limit(1);
  return donor ?? null;
}

/** Saves a donor's Monthly row, taking over the donor's old one-time entry if there is one. */
async function saveMasterDonor(values: typeof donorMap.$inferInsert): Promise<void> {
  const replaced = await db
    .update(donorMap)
    .set({ ...values, isRecurring: true, updatedAt: new Date() })
    .where(and(eq(donorMap.email, values.email), eq(donorMap.isRecurring, false)))
    .returning({ id: donorMap.id });
  // Plain insert: production donor_map has no unique index on email, and the sync
  // lock keeps this single-writer (callers checked the email just before).
  if (replaced.length === 0) await db.insert(donorMap).values({ ...values, isRecurring: true });
}

/**
 * The donor may already have a Monthly row that is not in donor_map (e.g. added by
 * hand before this integration). Link that row instead of creating a second one.
 */
async function findOrAdoptMasterDonor(tx: NormalizedTransaction) {
  const donor = await getMasterDonor(tx.email);
  if (donor) return donor;

  const itemId = await findDonorByEmail(tx.email);
  if (!itemId) return null;

  const labels = await getMasterRowLabels(itemId);
  const currency = labels.currency in ILS_RATES ? labels.currency : tx.currency;
  const txDate = dateString(tx.transactionDate);
  await saveMasterDonor({
    email: tx.email,
    name: tx.name || null,
    mondayItemId: Number(itemId),
    firstDonationDate: txDate,
    lastDonationDate: txDate,
    amount: tx.amount,
    currency,
    platform: tx.platform,
    agreementId: tx.agreementId,
    // Keep the row's own status; only a recent charge changes it
    status: ['active', 'pending', 'inactive'].includes(labels.status) ? labels.status : 'active',
    historyTotal: String(await computeHistoryTotal(itemId, tx.email, currency)),
  });
  console.log(`[donor-service] Linked existing Monthly row ${itemId} (${currency}) for ${tx.email}`);
  return getMasterDonor(tx.email);
}

/**
 * donor_map points at a Monthly row that no longer exists. If the board has another
 * row with this email, point donor_map at it. Returns the row id or null.
 */
async function relinkMasterRow(donorId: number, staleItemId: number, tx: NormalizedTransaction): Promise<number | null> {
  const itemId = await findDonorByEmail(tx.email);
  if (!itemId || Number(itemId) === staleItemId) return null;
  await db.update(donorMap).set({ mondayItemId: Number(itemId), updatedAt: new Date() }).where(eq(donorMap.id, donorId));
  console.log(`[donor-service] Re-linked ${tx.email} from missing row ${staleItemId} to Monthly row ${itemId}`);
  return Number(itemId);
}

// One-time board lookups are cached per process, so a backfill that handles the
// same donor several times in a row never creates a second row before Monday's
// search index has caught up.
const oneTimeRowCache = new Map<string, string | null>();

async function findOneTimeRow(email: string): Promise<string | null> {
  if (oneTimeRowCache.has(email)) return oneTimeRowCache.get(email)!;
  const id = await findOneTimeDonorByEmail(email);
  oneTimeRowCache.set(email, id);
  return id;
}

const isDeletedItemError = (err: unknown) => {
  const msg = err instanceof Error ? err.message : '';
  return /inactive|non-active|NOT_ACTIVE|Item not found/.test(msg);
};

export async function upsertDonor(tx: NormalizedTransaction): Promise<number> {
  const txDate = dateString(tx.transactionDate);
  const master = await findOrAdoptMasterDonor(tx);

  // PayPal donation already on the donor's row from a manual import: keep the
  // imported subitem, only refresh Total Donated / Platform
  if (tx.platform === 'paypal') {
    if (master && (await alreadyImported(String(master.mondayItemId), tx))) {
      await updateDonorItem(String(master.mondayItemId), {
        totalDonated: await getDonorTotal(tx.email, master.currency),
        platform: await getDonorPlatforms(tx.email),
      });
      console.log(`[donor-service] Already imported on Monthly row ${master.mondayItemId}, no new subitem for ${tx.email}`);
      return Number(master.mondayItemId);
    }
    const oneTimeRow = !master && !tx.isRecurring ? await findOneTimeRow(tx.email) : null;
    if (oneTimeRow && (await alreadyImported(oneTimeRow, tx))) {
      const rowCurrency = (await getOneTimeRowFields(oneTimeRow)).currency.trim().toUpperCase();
      await updateOneTimeParentItem(oneTimeRow, {
        totalDonated: await getDonorTotal(tx.email, rowCurrency in ILS_RATES ? rowCurrency : tx.currency),
        platform: await getDonorPlatforms(tx.email),
      });
      console.log(`[donor-service] Already imported on One-time row ${oneTimeRow}, no new subitem for ${tx.email}`);
      return Number(oneTimeRow);
    }
  }

  // One-time donation from a donor who already has a Monthly row -> goes on that row
  if (!tx.isRecurring && master) {
    try {
      await addOneTimeToMaster(master, tx, txDate);
      return Number(master.mondayItemId);
    } catch (err) {
      if (!isDeletedItemError(err)) throw err;
      const relinked = await relinkMasterRow(master.id, Number(master.mondayItemId), tx);
      if (relinked) {
        await addOneTimeToMaster({ ...master, mondayItemId: relinked }, tx, txDate);
        return relinked;
      }
      console.log(`[donor-service] Monthly row ${master.mondayItemId} deleted/archived, logging one-time donation on One-time board for ${tx.email}`);
      // fall through to the One-time board
    }
  }

  if (!tx.isRecurring) return upsertOneTimeDonor(tx, txDate);

  if (!master) return createNewDonor(tx, txDate);

  let mondayItemId = Number(master.mondayItemId);
  try {
    await updateExistingDonor(master.id, mondayItemId, master.currency, tx, txDate);
  } catch (err: unknown) {
    if (!isDeletedItemError(err)) throw err;
    const relinked = await relinkMasterRow(master.id, mondayItemId, tx);
    if (relinked) {
      mondayItemId = relinked;
    } else {
      console.log(`[donor-service] Monday item ${master.mondayItemId} is deleted/archived, recreating for ${tx.email}`);
      mondayItemId = await recreateDonor(master.id, tx, txDate);
    }
    await updateExistingDonor(master.id, mondayItemId, master.currency, tx, txDate);
  }
  return mondayItemId;
}

async function upsertOneTimeDonor(tx: NormalizedTransaction, txDate: string): Promise<number> {
  let parentItemId = await findOneTimeRow(tx.email);

  if (!parentItemId) {
    parentItemId = await createOneTimeDonorParentItem({
      email: tx.email,
      name: tx.name,
      date: txDate,
      amount: tx.amount,
      currency: tx.currency,
      totalDonated: await getDonorTotal(tx.email, tx.currency),
      platform: await getDonorPlatforms(tx.email),
    });
    oneTimeRowCache.set(tx.email, parentItemId);
    console.log(`[donor-service] Created one-time donor item for ${tx.email} (Monday item ${parentItemId})`);
  } else if (await isHistorical(tx)) {
    const rowCurrency = (await getOneTimeRowFields(parentItemId)).currency.trim().toUpperCase();
    await updateOneTimeParentItem(parentItemId, {
      totalDonated: await getDonorTotal(tx.email, rowCurrency in ILS_RATES ? rowCurrency : tx.currency),
      platform: await getDonorPlatforms(tx.email),
    });
  } else {
    await updateOneTimeParentItem(parentItemId, {
      date: txDate,
      amount: tx.amount,
      currency: tx.currency,
      totalDonated: await getDonorTotal(tx.email, tx.currency),
      platform: await getDonorPlatforms(tx.email),
    });
  }

  await logDonation(parentItemId, {
    date: txDate,
    amount: tx.amount,
    currency: tx.currency,
    status: subitemStatus(tx.status),
    kind: kindLabel(tx),
  });

  console.log(`[donor-service] Added donation subitem for one-time donor ${tx.email}`);
  return Number(parentItemId);
}

async function addOneTimeToMaster(
  master: typeof donorMap.$inferSelect,
  tx: NormalizedTransaction,
  txDate: string,
): Promise<void> {
  const itemId = String(master.mondayItemId);
  // Status and Last Donation Date stay tied to the monthly charges
  await updateDonorItem(itemId, {
    totalDonated: await getDonorTotal(tx.email, master.currency),
    platform: await getDonorPlatforms(tx.email),
  });
  await logDonation(itemId, {
    date: txDate,
    amount: tx.amount,
    currency: tx.currency,
    status: subitemStatus(tx.status),
    kind: kindLabel(tx),
  });
  console.log(`[donor-service] Added one-time donation to Monthly row of ${tx.email}`);
}

/**
 * Moves every One-time row of `email` onto the Monthly row `masterItemId`:
 * copies the donation subitems, then archives the One-time row(s).
 * Returns how many rows were moved.
 */
export async function moveOneTimeRowsToMaster(
  email: string,
  masterItemId: string,
  rowIds?: string[],
): Promise<number> {
  const ids = rowIds ?? [await findOneTimeRow(email)].filter((x): x is string => !!x);
  for (const rowId of ids) {
    let subitems = await getDonationSubitems(rowId);
    if (subitems.length === 0) {
      // Legacy row (before subitems existed): its single donation lives on the row itself
      const f = await getOneTimeRowFields(rowId);
      if (f.date && f.amount) {
        subitems = [{ id: rowId, name: 'One-time', date: f.date, amount: f.amount, currency: f.currency || 'ILS', status: 'Succeeded' }];
      }
    }
    for (const s of subitems) {
      await createDonationSubitem(masterItemId, {
        date: s.date,
        amount: s.amount,
        currency: s.currency,
        status: s.status || 'Succeeded',
        // keep a type marker on copied history
        kind: /\| .*(Monthly|One-time)$/.test(s.name) ? s.name.split(' | ').pop() : 'One-time',
      });
    }
    await archiveItem(rowId);
    console.log(`[donor-service] Moved One-time row ${rowId} (${subitems.length} donation(s)) to Monthly row ${masterItemId} for ${email}`);
  }
  oneTimeRowCache.set(email, null);
  return ids.length;
}

async function createNewDonor(
  tx: NormalizedTransaction,
  today: string,
  mondayBoardStatus: 'Active' | 'Pending' = 'Active',
): Promise<number> {
  // Monthly dates come from monthly charges; the total covers every donation
  const dates = await getDonorDates(tx.email, tx.isRecurring);
  const firstDate = dates.first ?? today;
  const lastDate = dates.last ?? today;
  // A donor whose charges stopped long ago (history load) does not start as Active
  const rowStatus = affectsStatus(mondayBoardStatus === 'Pending' ? today : lastDate) ? mondayBoardStatus : 'Inactive';

  const mondayItemId = await createDonorItem({
    email: tx.email,
    name: tx.name,
    amount: tx.amount,
    currency: tx.currency,
    platform: tx.platform,
    platformLabel: await getDonorPlatforms(tx.email),
    firstDonationDate: firstDate,
    lastDonationDate: lastDate,
    isRecurring: tx.isRecurring,
    agreementId: tx.agreementId,
    mondayBoardStatus: rowStatus,
    totalDonated: await getDonorTotal(tx.email, tx.currency),
  });

  await saveMasterDonor({
    email: tx.email,
    name: tx.name || null,
    mondayItemId: Number(mondayItemId),
    firstDonationDate: firstDate,
    lastDonationDate: lastDate,
    amount: tx.amount,
    currency: tx.currency,
    platform: tx.platform,
    agreementId: tx.agreementId,
    status: rowStatus.toLowerCase(),
  });

  // A one-time donor who became monthly: bring their One-time history over first
  await moveOneTimeRowsToMaster(tx.email, String(mondayItemId));

  // Log this donation as a subitem in the donor's history
  await logDonation(mondayItemId, {
    date: today,
    amount: tx.amount,
    currency: tx.currency,
    status: mondayBoardStatus === 'Pending' ? 'Failed' : 'Succeeded',
    kind: kindLabel(tx),
  });

  console.log(`[donor-service] Created new donor: ${tx.email} (Monday item ${mondayItemId}, recurring=${tx.isRecurring})`);
  return Number(mondayItemId);
}

async function recreateDonor(existingDonorId: number, tx: NormalizedTransaction, today: string): Promise<number> {
  const mondayItemId = await createDonorItem({
    email: tx.email,
    name: tx.name,
    amount: tx.amount,
    currency: tx.currency,
    platform: tx.platform,
    platformLabel: await getDonorPlatforms(tx.email),
    firstDonationDate: today,
    lastDonationDate: today,
    isRecurring: tx.isRecurring,
    agreementId: tx.agreementId,
  });

  await db
    .update(donorMap)
    .set({
      mondayItemId: Number(mondayItemId),
      lastDonationDate: today,
      amount: tx.amount,
      status: 'active',
      updatedAt: new Date(),
    })
    .where(eq(donorMap.id, existingDonorId));

  console.log(`[donor-service] Recreated donor: ${tx.email} (new Monday item ${mondayItemId})`);
  return Number(mondayItemId);
}

async function updateExistingDonor(
  donorId: number,
  mondayItemId: number,
  donorCurrency: string,
  tx: NormalizedTransaction,
  today: string,
): Promise<void> {
  const historical = await isHistorical(tx, true);
  const current = affectsStatus(today);
  await updateDonorItem(String(mondayItemId), {
    ...(historical ? {} : { lastDonationDate: today, amount: tx.amount, ...(current ? { status: 'Active' as const } : {}) }),
    totalDonated: await getDonorTotal(tx.email, donorCurrency),
    platform: await getDonorPlatforms(tx.email),
  });

  if (!historical) {
    await db
      .update(donorMap)
      .set({
        lastDonationDate: today,
        amount: tx.amount,
        ...(current ? { status: 'active' } : {}),
        updatedAt: new Date(),
      })
      .where(eq(donorMap.id, donorId));
  }

  // Log this donation as a new subitem in the donor's history
  await logDonation(String(mondayItemId), {
    date: today,
    amount: tx.amount,
    currency: tx.currency,
    status: 'Succeeded',
    kind: kindLabel(tx),
  });

  console.log(`[donor-service] Updated existing donor: ${tx.email}`);
}

/**
 * Marks a recurring donor as Pending when their charge fails.
 * Also logs the failed donation as a subitem in the donor's history.
 */
export async function markDonorPendingByEmail(
  email: string,
  failedDonation?: { date: string; amount: string | number; currency: string; kind?: string },
): Promise<void> {
  const donor = await getMasterDonor(email);

  if (!donor) {
    console.log(`[donor-service] markDonorPending: no donor found for ${email}`);
    return;
  }

  if (failedDonation && !affectsStatus(failedDonation.date)) {
    console.log(`[donor-service] Old failed charge of ${email} (${failedDonation.date}), status unchanged`);
  } else if (donor.status !== 'pending') {
    try {
      await updateDonorItem(String(donor.mondayItemId), { status: 'Pending' });
    } catch (err: unknown) {
      if (isDeletedItemError(err)) {
        console.log(`[donor-service] Monday item ${donor.mondayItemId} deleted, skipping Pending update for ${email}`);
        return;
      }
      throw err;
    }

    await db
      .update(donorMap)
      .set({ status: 'pending', updatedAt: new Date() })
      .where(eq(donorMap.id, donor.id));

    console.log(`[donor-service] Marked donor Pending: ${email}`);
  } else {
    console.log(`[donor-service] Donor ${email} already Pending - logging failed charge only`);
  }

  // Always log the failed charge as a subitem
  if (failedDonation) {
    try {
      await logDonation(String(donor.mondayItemId), {
        date: failedDonation.date,
        amount: failedDonation.amount,
        currency: failedDonation.currency,
        status: 'Failed',
        kind: failedDonation.kind,
      });
    } catch (err: unknown) {
      if (!isDeletedItemError(err)) throw err;
      console.log(`[donor-service] Monday item ${donor.mondayItemId} deleted, failed charge of ${email} not logged`);
    }
  }
}

/**
 * Ensures a donor is marked Pending for a failed recurring charge.
 * If no donor row exists (e.g. email only resolved after system went live), creates a Pending donor in Monday.
 */
export async function ensureDonorPending(email: string, tx: NormalizedTransaction): Promise<void> {
  const donor = await findOrAdoptMasterDonor({ ...tx, email });

  if (donor) {
    await markDonorPendingByEmail(email, {
      date: dateString(tx.transactionDate),
      amount: tx.amount,
      currency: tx.currency,
      kind: kindLabel(tx),
    });
    return;
  }

  const today = dateString(tx.transactionDate);
  await createNewDonor({ ...tx, email }, today, 'Pending');
  console.log(`[donor-service] Created new donor with Pending status: ${email}`);
}
