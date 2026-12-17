import { and, desc, eq } from 'drizzle-orm';
import { db } from './db';
import { donorMap, transactions } from '../db/schema';
import type { NormalizedTransaction } from '../types';
import { findDonorByEmail, updateDonorItem } from './monday';

const mask = (e: string) => e.replace(/^(.).*?(@.*)$/, '$1***$2');

/**
 * A donor can change the email of their PayPal account while the subscription goes on. Donors
 * are matched by email, so that would open a second Monthly row. Returns the email to store a
 * new charge under, so the donor keeps one row:
 *  - normally the donor is switched to the new email (stored payments, donor_map, Monday row)
 *  - if the old email also donates outside PayPal, the new email is already in use, or this
 *    charge is older than the stored ones, the charge is stored under the email already known
 *  - same if the switch fails: the donation must be saved, and the next charge tries again
 */
export async function resolveSubscriberEmail(tx: NormalizedTransaction): Promise<string> {
  if (tx.platform !== 'paypal' || !tx.isRecurring || !tx.agreementId) return tx.email;
  const [last] = await db
    .select({ email: transactions.email, date: transactions.transactionDate })
    .from(transactions)
    .where(and(eq(transactions.platform, 'paypal'), eq(transactions.agreementId, tx.agreementId)))
    .orderBy(desc(transactions.transactionDate))
    .limit(1);
  if (!last || last.email === tx.email) return tx.email;

  try {
    return await switchEmail(tx, last.email, last.date);
  } catch (err) {
    console.error(`[email-change] Could not switch ${mask(last.email)} to ${mask(tx.email)}:`, err);
    return last.email;
  }
}

async function switchEmail(tx: NormalizedTransaction, known: string, lastDate: Date): Promise<string> {
  const [knownPlatforms, knownDonors, newTx, newDonor] = await Promise.all([
    db.selectDistinct({ platform: transactions.platform }).from(transactions).where(eq(transactions.email, known)),
    db.select().from(donorMap).where(eq(donorMap.email, known)),
    db.select({ id: transactions.id }).from(transactions).where(eq(transactions.email, tx.email)).limit(1),
    db.select({ id: donorMap.id }).from(donorMap).where(eq(donorMap.email, tx.email)).limit(1),
  ]);
  const payPalOnly = [...knownPlatforms, ...knownDonors].every(x => x.platform === 'paypal');
  const inUse = newTx.length > 0 || newDonor.length > 0 || !!(await findDonorByEmail(tx.email));
  if (!payPalOnly || inUse || tx.transactionDate <= lastDate) {
    console.log(`[email-change] Subscription of ${mask(known)} now pays as ${mask(tx.email)}: kept under ${mask(known)}`);
    return known;
  }

  for (const donor of knownDonors.filter(d => d.isRecurring)) {
    await updateDonorItem(String(donor.mondayItemId), { email: tx.email });
  }
  await db.transaction(async t => {
    await t.update(transactions).set({ email: tx.email }).where(eq(transactions.email, known));
    await t.update(donorMap).set({ email: tx.email, updatedAt: new Date() }).where(eq(donorMap.email, known));
  });
  console.log(`[email-change] Donor ${mask(known)} is now ${mask(tx.email)}`);
  return tx.email;
}
