import 'dotenv/config';
import { writeFileSync } from 'fs';
import { and, eq } from 'drizzle-orm';
import { db } from '../src/lib/db';
import { donorMap, transactions } from '../src/db/schema';
import { getSubscription } from '../src/lib/paypal';
import { subscriptionsByEmail } from '../src/lib/paypal-subscriptions';

/**
 * One-off clean-up of older Monday data (client feedback, 2026-12-17):
 *   --dates    First Donation Date of Monthly rows: the first monthly charge in the DB, or the
 *              PayPal subscription start when it is older than the PayPal history (3 years)
 *   --labels   adds "PayPal/Hyp Monthly/One-time" to subitem names that do not have it
 * Dry run by default, --commit to write. Every old value is saved to BACKUP first.
 */
const COMMIT = process.argv.includes('--commit');
const BACKUP = process.argv[process.argv.indexOf('--backup') + 1];
const HISTORY_START = '2023-12-16';
const BATCH = 20;
const ist = (d: Date | string) => new Date(d).toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' });
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function monday(query: string, variables: Record<string, unknown> = {}): Promise<any> {
  for (let i = 0; i < 6; i++) {
    const r = await fetch('https://api.monday.com/v2', {
      method: 'POST',
      headers: { Authorization: process.env.MONDAY_API_KEY!, 'Content-Type': 'application/json', 'API-Version': '2024-10' },
      body: JSON.stringify({ query, variables }),
    });
    const text = await r.text();
    if (r.status === 429 && /daily/i.test(text)) throw new Error('daily call limit reached');
    const j = r.ok ? JSON.parse(text) : null;
    if (j && !j.errors && !j.error_code) return j.data;
    if (r.ok && !/complexity|rate|limit|concurren/i.test(text)) throw new Error(text.slice(0, 400));
    await sleep(15000);
  }
  throw new Error('Monday keeps refusing calls');
}

interface Row { id: string; board: 'M' | 'O'; email: string; first: string; subitems: { id: string; name: string; boardId: string; date: string; amount: number; currency: string; status: string }[] }

async function loadRows(board: 'M' | 'O'): Promise<Row[]> {
  const m = board === 'M';
  const emailCol = m ? process.env.MONDAY_COL_EMAIL! : process.env.MONDAY_ONE_TIME_COL_EMAIL || 'email';
  const firstCol = m ? process.env.MONDAY_COL_FIRST_DATE! : 'date4';
  const sc = m ? ['date0', 'numeric_mm1r4h80', 'text_mm1rvmyd', 'text_mm1rzyms'] : ['date0', 'numeric_mm1rzvm9', 'text_mm1rvdwf', 'text_mm1r5s4v'];
  const f = `id column_values(ids:["${emailCol}","${firstCol}"]){id text} subitems{id name board{id} column_values(ids:${JSON.stringify(sc)}){id text}}`;
  const out: Row[] = [];
  let page = (await monday(`query($b:[ID!]){boards(ids:$b){items_page(limit:50){cursor items{${f}}}}}`, { b: [m ? process.env.MONDAY_MASTER_BOARD_ID : process.env.MONDAY_BOARD_ONE_TIME] })).boards[0].items_page;
  for (;;) {
    for (const it of page.items) {
      const v = (o: any, id: string) => o.column_values.find((c: any) => c.id === id)?.text ?? '';
      out.push({ id: it.id, board, email: v(it, emailCol).trim().toLowerCase(), first: v(it, firstCol), subitems: (it.subitems ?? []).map((s: any) => ({ id: s.id, name: s.name, boardId: s.board.id, date: v(s, sc[0]), amount: Number(v(s, sc[1])), currency: v(s, sc[2]).trim().toUpperCase(), status: v(s, sc[3]) })) });
    }
    if (!page.cursor) return out;
    page = (await monday(`query($c:String!){next_items_page(limit:50,cursor:$c){cursor items{${f}}}}`, { c: page.cursor })).next_items_page;
  }
}

type Change = { board: string; item: string; values: Record<string, unknown> };
async function apply(changes: Change[]): Promise<void> {
  for (let i = 0; i < changes.length; i += BATCH) {
    const part = changes.slice(i, i + BATCH);
    const vars: Record<string, unknown> = {};
    part.forEach((c, n) => (vars[`v${n}`] = JSON.stringify(c.values)));
    await monday(
      `mutation(${part.map((_, n) => `$v${n}:JSON!`).join(',')}){${part.map((c, n) => `m${n}:change_multiple_column_values(board_id:${c.board},item_id:${c.item},column_values:$v${n}){id}`).join(' ')}}`,
      vars,
    );
    if ((i / BATCH) % 25 === 0) console.log(`  ${Math.min(i + BATCH, changes.length)}/${changes.length}`);
    await sleep(400);
  }
}

(async () => {
  const rows = [...(await loadRows('M')), ...(await loadRows('O'))];
  if (COMMIT) { if (!BACKUP || BACKUP.startsWith('--')) throw new Error('--backup PATH is required'); writeFileSync(BACKUP, JSON.stringify(rows), { mode: 0o600, flag: 'wx' }); }
  const tx = await db.select().from(transactions);
  const byEmail = new Map<string, typeof tx>();
  for (const t of tx) byEmail.set(t.email.toLowerCase(), [...(byEmail.get(t.email.toLowerCase()) ?? []), t]);

  if (process.argv.includes('--dates')) {
    const starts = new Map<string, string>();
    for (const [email, ids] of await subscriptionsByEmail())
      for (const id of ids) {
        const s = (await getSubscription(id)) as { start_time?: string };
        if (s.start_time && ist(s.start_time) < HISTORY_START && ist(s.start_time) < (starts.get(email) ?? '9')) starts.set(email, ist(s.start_time));
      }
    const changes: Change[] = []; const src = { db: 0, subscription: 0 };
    for (const r of rows.filter(r => r.board === 'M' && r.email)) {
      const charge = (byEmail.get(r.email) ?? []).filter(t => t.isRecurring && t.status === 'succeeded').map(t => ist(t.transactionDate)).sort()[0];
      const real = [charge, starts.get(r.email)].filter((x): x is string => !!x).sort()[0];
      if (!real || !r.first || r.first <= real) continue;
      src[real === charge ? 'db' : 'subscription']++;
      changes.push({ board: process.env.MONDAY_MASTER_BOARD_ID!, item: r.id, values: { [process.env.MONDAY_COL_FIRST_DATE!]: { date: real } } });
      if (changes.length <= 6 || r.id === '3408729858') console.log(`  row ${r.id}: ${r.first} -> ${real}`);
      // Hyp keeps its own date in donor_map: verify-status takes the monthly charge day from it
      if (COMMIT) await db.update(donorMap).set({ firstDonationDate: real }).where(and(eq(donorMap.mondayItemId, Number(r.id)), eq(donorMap.platform, 'paypal')));
    }
    console.log(`[dates] ${changes.length} row(s)`, src);
    if (COMMIT) await apply(changes);
  }

  if (process.argv.includes('--labels')) {
    const changes: Change[] = []; const kinds: Record<string, number> = {}; const skipped: Record<string, string[]> = {};
    const skip = (why: string, x: string) => (skipped[why] ??= []).push(x);
    for (const r of rows) for (const s of r.subitems) {
      if (/\| (PayPal|Hyp) (Monthly|One-time)$/.test(s.name)) continue;
      const type = s.name.match(/ \| (Monthly|One-time)$/)?.[1];
      const same = (byEmail.get(r.email) ?? []).filter(t => Math.abs(Number(t.amount) - s.amount) < 0.01);
      const failed = /failed/i.test(s.status || s.name);
      const days = (t: (typeof tx)[number]) => Math.abs(Date.parse(ist(t.transactionDate)) - Date.parse(s.date)) / 864e5;
      const near = same.filter(t => days(t) <= 2);
      let hit = near.filter(t => t.currency === s.currency && (t.status === 'failed') === failed);
      if (!hit.length) hit = same.filter(t => t.currency === s.currency && (t.status === 'failed') === failed && ist(t.transactionDate).slice(0, 7) === s.date.slice(0, 7));
      if (!hit.length) { skip(near.length ? 'same date and amount, other currency or status' : 'no donation in DB', `${r.id}/${s.id} ${s.name}`); continue; }
      const best = Math.min(...hit.map(days));
      const names = new Set(hit.filter(t => days(t) === best).map(t => `${t.platform === 'paypal' ? 'PayPal' : 'Hyp'} ${t.isRecurring ? 'Monthly' : 'One-time'}`));
      if (names.size > 1) { skip('ambiguous', `${r.id}/${s.id} ${s.name}`); continue; }
      const kind = [...names][0]; const base = type ? s.name.slice(0, -` | ${type}`.length) : s.name;
      kinds[kind] = (kinds[kind] ?? 0) + 1;
      changes.push({ board: s.boardId, item: s.id, values: { name: `${base} | ${kind}` } });
      if (changes.length <= 4) console.log(`  ${s.name}  ->  ${base} | ${kind}`);
    }
    console.log(`[labels] ${changes.length} subitem(s)`, kinds);
    for (const [why, l] of Object.entries(skipped)) console.log(`[labels] left as is, ${why}: ${l.length} e.g. ${l.slice(0, 5).join(' ; ')}`);
    if (COMMIT) await apply(changes);
  }
  console.log(COMMIT ? 'Done' : 'Dry run, nothing written'); process.exit(0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
