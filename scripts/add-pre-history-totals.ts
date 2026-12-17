import 'dotenv/config';
import { writeFileSync } from 'fs';
import { eq } from 'drizzle-orm';
import { db } from '../src/lib/db';
import { donorMap, transactions } from '../src/db/schema';
import { getSubscription } from '../src/lib/paypal';
import { subscriptionsByEmail } from '../src/lib/paypal-subscriptions';
import { getDonorTotal } from '../src/lib/donor-service';
import { convert, round2 } from '../src/lib/currency';
import { updateDonorItem } from '../src/lib/monday';

/**
 * One-off (client request, 2026-12-17): adds monthly PayPal payments from before HISTORY_START
 * to Total Donated. PayPal only returns 3 years of payments, but each subscription reports how
 * many cycles it completed, so: missing = cycles - failed - payments in the DB, times the
 * monthly amount. Saved in donor_map.history_total, which getDonorTotal adds to the DB sum.
 * Skips donors who already have a history total, whose amount changed, or whose count does not
 * fit the months since the subscription started. Dry run by default, --commit --backup PATH to write.
 */
const COMMIT = process.argv.includes('--commit');
const BACKUP = process.argv[process.argv.indexOf('--backup') + 1];
const HISTORY_START = '2023-12-16';
const ist = (d: Date | string) => new Date(d).toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' });
interface Sub { start_time?: string; billing_info?: { failed_payments_count?: number; cycle_executions?: { cycles_completed: number }[] } }

(async () => {
  const tx = await db.select().from(transactions);
  const donors = await db.select().from(donorMap);
  const plan: { id: number; row: number; email: string; currency: string; payments: number; amount: number; history: number; before: number }[] = [];
  for (const [email, ids] of await subscriptionsByEmail()) {
    for (const id of ids) {
      const s = (await getSubscription(id)) as Sub;
      if (!s.start_time || ist(s.start_time) >= HISTORY_START) continue;
      // A donor who changed email has the same subscription on two rows: count it once, on the older one
      const first = tx.filter(t => t.agreementId === id).sort((a, b) => +a.transactionDate - +b.transactionDate)[0];
      if (first && first.email !== email) { console.log(`  subscription shared with another email, left out of row ${donors.find(d => d.email === email && d.isRecurring)?.mondayItemId}`); continue; }
      const mine = donors.filter(d => d.email === email && d.isRecurring);
      const row = mine[0]?.mondayItemId;
      const skip = (why: string) => console.log(`  skipped row ${row}: ${why}`);
      if (!mine.length || new Set(mine.map(d => d.mondayItemId)).size > 1) { skip('no single Monthly row'); continue; }
      if (mine.some(d => Number(d.historyTotal ?? 0) > 0) || plan.some(p => p.email === email)) { skip('already has a history total'); continue; }
      const paid = tx.filter(t => t.agreementId === id && t.status === 'succeeded');
      const amounts = new Set(paid.map(t => `${Number(t.amount)} ${t.currency}`));
      if (amounts.size !== 1) { skip(`amount changed (${[...amounts].join(', ')})`); continue; }
      const cycles = (s.billing_info?.cycle_executions ?? []).reduce((n, c) => n + c.cycles_completed, 0);
      const payments = cycles - (s.billing_info?.failed_payments_count ?? 0) - paid.length;
      let months = 0;
      for (const d = new Date(s.start_time); ist(d) < HISTORY_START; d.setMonth(d.getMonth() + 1)) months++;
      if (payments <= 0 || payments > months || payments < months - 1) { skip(`${payments} payments do not fit ${months} months`); continue; }
      // getDonorTotal reads one non-null history_total per email: keep it on that row
      const target = mine.find(d => d.historyTotal != null) ?? mine[0];
      const amount = Number(paid[0].amount);
      plan.push({ id: target.id, row: row!, email, currency: target.currency, payments, amount, history: round2(convert(payments * amount, paid[0].currency, target.currency)), before: await getDonorTotal(email, target.currency) });
    }
  }
  const sums: Record<string, number> = {};
  for (const p of plan) { sums[p.currency] = round2((sums[p.currency] ?? 0) + p.history); console.log(`  row ${p.row}: ${p.payments} x ${p.amount} = +${p.history} ${p.currency}, total ${p.before} -> ${round2(p.before + p.history)}`); }
  console.log(`[history] ${plan.length} donor(s)`, sums);
  if (!COMMIT) { console.log('Dry run, nothing written'); process.exit(0); }
  if (!BACKUP || BACKUP.startsWith('--')) throw new Error('--backup PATH is required');
  writeFileSync(BACKUP, JSON.stringify(plan), { mode: 0o600, flag: 'wx' });
  let bad = 0;
  for (const p of plan) {
    await db.update(donorMap).set({ historyTotal: String(p.history), updatedAt: new Date() }).where(eq(donorMap.id, p.id));
    const total = await getDonorTotal(p.email, p.currency);
    if (Math.abs(total - p.before - p.history) > 0.02) { bad++; console.log(`  CHECK row ${p.row}: ${total}`); }
    await updateDonorItem(String(p.row), { totalDonated: total });
  }
  console.log(`Done, unexpected totals: ${bad}`);
  process.exit(0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
