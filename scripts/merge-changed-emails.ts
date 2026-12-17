import 'dotenv/config';
import { writeFileSync } from 'fs';
import { and, eq } from 'drizzle-orm';
import { db } from '../src/lib/db';
import { donorMap, transactions } from '../src/db/schema';
import { getDonorTotal } from '../src/lib/donor-service';
import { convert, round2 } from '../src/lib/currency';
import { archiveItem, createDonationSubitem, getDonationSubitems, updateDonorItem } from '../src/lib/monday';

/**
 * One-off (client request, 2026-12-17): merges the two Monthly rows of donors who changed their
 * PayPal email. Same person = same subscription, same PayPal account id and same name.
 * The row with the newest email stays: it gets the older donations, first date and history total.
 * The other row is archived. Safe to run again. Dry run by default, --commit --backup PATH to write.
 */
const COMMIT = process.argv.includes('--commit');
const BACKUP = process.argv[process.argv.indexOf('--backup') + 1];
type Tx = typeof transactions.$inferSelect;
const accountId = (t: Tx) => (t.rawPayload as { payer_info?: { account_id?: string } } | null)?.payer_info?.account_id;
const norm = (s: string | null) => (s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();

async function setFirstDate(itemId: number, date: string): Promise<void> {
  const r = await fetch('https://api.monday.com/v2', {
    method: 'POST',
    headers: { Authorization: process.env.MONDAY_API_KEY!, 'Content-Type': 'application/json', 'API-Version': '2024-10' },
    body: JSON.stringify({
      query: 'mutation($b:ID!,$i:ID!,$v:JSON!){change_multiple_column_values(board_id:$b,item_id:$i,column_values:$v){id}}',
      variables: { b: process.env.MONDAY_MASTER_BOARD_ID, i: itemId, v: JSON.stringify({ [process.env.MONDAY_COL_FIRST_DATE!]: { date } }) },
    }),
  });
  const j = (await r.json()) as { errors?: unknown };
  if (!r.ok || j.errors) throw new Error(JSON.stringify(j).slice(0, 300));
}

(async () => {
  const all = await db.select().from(transactions);
  const donors = await db.select().from(donorMap);
  const bySub = new Map<string, Tx[]>();
  for (const t of all) if (t.platform === 'paypal' && t.agreementId) bySub.set(t.agreementId, [...(bySub.get(t.agreementId) ?? []), t]);

  const plan = [];
  for (const list of bySub.values()) {
    const emails = [...new Set(list.sort((a, b) => +a.transactionDate - +b.transactionDate).map(t => t.email))];
    if (emails.length < 2) continue;
    const newest = list[list.length - 1].email;
    const older = emails.filter(e => e !== newest);
    const ids = new Set(list.map(accountId)), names = new Set(list.map(t => norm(t.name)));
    const keep = donors.filter(d => d.email === newest), drop = donors.filter(d => older.includes(d.email));
    if (older.length !== 1 || ids.size !== 1 || ids.has(undefined) || names.size !== 1 || keep.length !== 1 || drop.length !== 1 || keep[0].currency !== drop[0].currency) {
      console.log(`  skipped ${list[0].name}: not a clear match`);
      continue;
    }
    const before = round2((await getDonorTotal(newest, keep[0].currency)) + (await getDonorTotal(older[0], drop[0].currency)));
    const have = new Set((await getDonationSubitems(String(keep[0].mondayItemId))).map(s => `${s.date}|${Number(s.amount)}`));
    const subs = (await getDonationSubitems(String(drop[0].mondayItemId))).filter(s => !have.has(`${s.date}|${Number(s.amount)}`)).sort((a, b) => b.date.localeCompare(a.date));
    const firstDate = [keep[0].firstDonationDate, drop[0].firstDonationDate].sort()[0];
    const history = round2(Number(keep[0].historyTotal ?? 0) + convert(Number(drop[0].historyTotal ?? 0), drop[0].currency, keep[0].currency));
    plan.push({ name: list[0].name, keep: keep[0], drop: drop[0], txIds: all.filter(t => t.email === older[0]).map(t => t.id), before, subs, firstDate, history });
  }
  for (const p of plan) console.log(`  ${p.name}: keep ${p.keep.mondayItemId}, archive ${p.drop.mondayItemId}, copy ${p.subs.length} donation(s), move ${p.txIds.length} payment(s), first ${p.keep.firstDonationDate} -> ${p.firstDate}, last ${p.keep.lastDonationDate}, total ${p.before} ${p.keep.currency}`);
  console.log(`[merge] ${plan.length} donor(s)`);
  if (!COMMIT) { console.log('Dry run, nothing written'); process.exit(0); }
  if (!BACKUP || BACKUP.startsWith('--')) throw new Error('--backup PATH is required');
  writeFileSync(BACKUP, JSON.stringify(plan), { mode: 0o600, flag: 'wx' });

  for (const p of plan) {
    const keepId = p.keep.mondayItemId, dropId = p.drop.mondayItemId;
    for (const s of p.subs) {
      await createDonationSubitem(String(keepId), { date: s.date, amount: Number(s.amount).toFixed(2), currency: s.currency, status: s.status || 'Succeeded', kind: s.name.split(' | ').pop() });
    }
    await db.transaction(async t => {
      await t.update(transactions).set({ mondayTxItemId: keepId }).where(and(eq(transactions.email, p.drop.email), eq(transactions.mondayTxItemId, dropId)));
      await t.update(transactions).set({ email: p.keep.email }).where(eq(transactions.email, p.drop.email));
      await t.delete(donorMap).where(eq(donorMap.id, p.drop.id));
      await t.update(donorMap).set({ firstDonationDate: p.firstDate, historyTotal: p.history ? String(p.history) : p.keep.historyTotal, updatedAt: new Date() }).where(eq(donorMap.id, p.keep.id));
    });
    const total = await getDonorTotal(p.keep.email, p.keep.currency);
    if (Math.abs(total - p.before) > 0.02) throw new Error(`${p.name}: total ${total}, expected ${p.before}; row ${dropId} was not archived`);
    await updateDonorItem(String(keepId), { totalDonated: total });
    await setFirstDate(keepId, p.firstDate);
    await archiveItem(String(dropId));
    console.log(`  merged ${p.name}: total ${total} ${p.keep.currency}`);
  }
  console.log('Done');
  process.exit(0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
