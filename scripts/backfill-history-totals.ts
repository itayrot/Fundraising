import 'dotenv/config';
import { and, eq, isNull } from 'drizzle-orm';
import { db } from '../src/lib/db';
import { donorMap } from '../src/db/schema';
import { updateDonorItem } from '../src/lib/monday';
import { computeHistoryTotal, getDonorTotal } from '../src/lib/donor-service';

/**
 * Sets donor_map.history_total for PayPal donors linked to a Monthly row before this
 * column existed: the row's hand-imported donations that are not in `transactions`.
 * Run it AFTER the PayPal history is in `transactions` (poll-paypal --from ... --commit),
 * otherwise donations the history load brings in would be counted twice.
 *
 *   npx tsx scripts/backfill-history-totals.ts            # dry run
 *   npx tsx scripts/backfill-history-totals.ts --commit   # save + update Total Donated
 */
const COMMIT = process.argv.includes('--commit');
const mask = (e: string) => e.replace(/^(.).*?(@.*)$/, '$1***$2');

async function main() {
  const donors = await db
    .select()
    .from(donorMap)
    .where(and(eq(donorMap.platform, 'paypal'), isNull(donorMap.historyTotal)));
  console.log(`[history] ${COMMIT ? 'COMMIT' : 'DRY RUN'} - ${donors.length} PayPal donor(s) without history_total`);

  let withHistory = 0;
  let errors = 0;
  for (const d of donors) {
    try {
      const history = await computeHistoryTotal(String(d.mondayItemId), d.email, d.currency);
      if (history > 0) withHistory++;
      console.log(`  ${mask(d.email)} row ${d.mondayItemId}: history ${history} ${d.currency}`);
      if (!COMMIT) continue;
      await db.update(donorMap).set({ historyTotal: String(history), updatedAt: new Date() }).where(eq(donorMap.id, d.id));
      await updateDonorItem(String(d.mondayItemId), { totalDonated: await getDonorTotal(d.email, d.currency) });
    } catch (err) {
      errors++;
      console.error(`[history] Error for ${mask(d.email)}:`, err);
    }
  }
  console.log(`[history] Done - ${withHistory} row(s) with imported history, errors: ${errors}${COMMIT ? '' : ' (nothing saved)'}`);
}

main()
  .then(() => process.exit(0))
  .catch(err => {
    console.error('[history] Fatal:', err);
    process.exit(1);
  });
