import type { CreateDonorInput, UpdateDonorInput } from '../types';
import { singlePlatformLabel } from './currency';

const MONDAY_API_URL = 'https://api.monday.com/v2';

const cols = {
  email: () => process.env.MONDAY_COL_EMAIL!,              // text_mkza29j2
  firstDate: () => process.env.MONDAY_COL_FIRST_DATE!,     // date4
  lastDate: () => process.env.MONDAY_COL_LAST_DATE!,       // date_mm1afpjt
  amount: () => process.env.MONDAY_COL_AMOUNT!,            // numbers
  currency: () => process.env.MONDAY_COL_CURRENCY!,        // color_mkzak51x (status type)
  platform: () => process.env.MONDAY_COL_PLATFORM!,        // text_mkzacamp
  status: () => process.env.MONDAY_COL_STATUS!,            // status7
  totalDonated: () => process.env.MONDAY_COL_TOTAL_DONATED!, // numeric_mm2e9sfz
};

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Monday refuses calls (daily quota used up, or still limited after all retries). */
export class MondayRateLimitError extends Error {}

async function mondayRequest(query: string, variables?: Record<string, unknown>): Promise<unknown> {
  const MAX_RETRIES = 5;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const response = await fetch(MONDAY_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: process.env.MONDAY_API_KEY!,
        'API-Version': '2024-01',
      },
      body: JSON.stringify({ query, variables }),
    });

    if (response.status === 429) {
      // The daily quota (10,000 calls on Pro) resets at 00:00 UTC, retrying now is useless
      if (/daily/i.test(await response.text())) throw new MondayRateLimitError('Monday API: daily call limit reached');
      const waitSec = Math.min(5 * 2 ** attempt, 60);
      console.log(`[monday] Rate limited (429), waiting ${waitSec}s before retry ${attempt + 1}/${MAX_RETRIES}`);
      await sleep(waitSec * 1000);
      continue;
    }

    if (!response.ok) {
      throw new Error(`Monday API HTTP error: ${response.status}`);
    }

    const data = (await response.json()) as { data: unknown; errors?: unknown[]; error_code?: string };

    if (data.error_code === 'ComplexityException') {
      const waitSec = Math.min(10 * 2 ** attempt, 60);
      console.log(`[monday] Complexity limit, waiting ${waitSec}s before retry ${attempt + 1}/${MAX_RETRIES}`);
      await sleep(waitSec * 1000);
      continue;
    }

    if (data.errors && data.errors.length > 0) {
      throw new Error(`Monday API error: ${JSON.stringify(data.errors)}`);
    }

    return data.data;
  }

  throw new MondayRateLimitError('Monday API: max retries exceeded due to rate limiting');
}

const normalizeEmail = (email: string) => email.trim().toLowerCase();

/**
 * Emails on each board, loaded once before a large run. An email that is not here needs
 * no search call; one that is here is still searched, so the matching stays Monday's.
 */
let boardEmails: { master: Set<string>; oneTime: Set<string> } | null = null;

export async function preloadBoardEmails(): Promise<void> {
  const emails = async (board: 'master' | 'oneTime') => new Set((await listBoardItems(board)).map(i => i.email));
  boardEmails = { master: await emails('master'), oneTime: await emails('oneTime') };
}

export async function findDonorByEmail(email: string): Promise<string | null> {
  if (boardEmails && !boardEmails.master.has(normalizeEmail(email))) return null;
  // Search by the email text column (text_mkza29j2)
  const query = `
    query ($boardId: ID!, $email: String!) {
      items_page_by_column_values(
        limit: 1
        board_id: $boardId
        columns: [{ column_id: "${cols.email()}", column_values: [$email] }]
      ) {
        items { id }
      }
    }
  `;

  const data = (await mondayRequest(query, {
    boardId: process.env.MONDAY_MASTER_BOARD_ID,
    email,
  })) as { items_page_by_column_values: { items: { id: string }[] } };

  const items = data.items_page_by_column_values?.items ?? [];
  return items.length > 0 ? items[0].id : null;
}

/** Currency (upper case) and Status (lower case) labels of a Monthly row. */
export async function getMasterRowLabels(itemId: string): Promise<{ currency: string; status: string }> {
  const data = (await mondayRequest(
    `query ($ids: [ID!]) { items(ids: $ids) { column_values(ids: ["${cols.currency()}", "${cols.status()}"]) { id text } } }`,
    { ids: [itemId] },
  )) as { items: { column_values: { id: string; text: string | null }[] }[] };
  const text = (id: string) => (data.items?.[0]?.column_values ?? []).find(c => c.id === id)?.text?.trim() ?? '';
  return { currency: text(cols.currency()).toUpperCase(), status: text(cols.status()).toLowerCase() };
}

/** Monday date column format */
function dateColVal(dateStr: string): object {
  return { date: dateStr };
}

export async function createDonorItem(donor: CreateDonorInput): Promise<string> {
  const columnValues = JSON.stringify({
    // Email - plain text column
    [cols.email()]: donor.email,
    // Dates - both first and last (date4 = Date, date_mm1afpjt = Last Donation Date)
    [cols.firstDate()]: dateColVal(donor.firstDonationDate),
    [cols.lastDate()]: dateColVal(donor.lastDonationDate),
    // Amount (monthly recurring amount)
    [cols.amount()]: donor.amount,
    // Total donated (sum of all succeeded transactions)
    ...(donor.totalDonated != null ? { [cols.totalDonated()]: donor.totalDonated } : {}),
    // Currency - status column (uses label)
    [cols.currency()]: { label: donor.currency },
    // Platform - plain text column ("Hyp", "PayPal" or "Hyp + PayPal")
    [cols.platform()]: donor.platformLabel ?? singlePlatformLabel(donor.platform),
    // Status - status column (uses label)
    [cols.status()]: { label: donor.mondayBoardStatus ?? 'Active' },
  });

  const mutation = `
    mutation ($boardId: ID!, $groupId: String!, $name: String!, $columnValues: JSON!) {
      create_item(
        board_id: $boardId
        group_id: $groupId
        item_name: $name
        column_values: $columnValues
        create_labels_if_missing: true
      ) {
        id
      }
    }
  `;

  const data = (await mondayRequest(mutation, {
    boardId: process.env.MONDAY_MASTER_BOARD_ID,
    groupId: process.env.MONDAY_GROUP_ACTIVE,
    name: donor.name || donor.email,
    columnValues,
  })) as { create_item: { id: string } };

  boardEmails?.master.add(normalizeEmail(donor.email));
  subitemBoards.set(data.create_item.id, 'monthly');
  return data.create_item.id;
}

/** One-time Donations board: column "Donor's email" has type=email, id from API (often "email") */
const oneTimeCols = {
  email: () => process.env.MONDAY_ONE_TIME_COL_EMAIL || 'email',
  date: 'date4',
  amount: 'numbers',
  currency: 'text_mm1tk2x8',
  // Optional status column on the one-time board (status type)
  status: () => process.env.MONDAY_ONE_TIME_COL_STATUS || null,
  // Optional columns added for the PayPal integration (skipped while not configured)
  totalDonated: () => process.env.MONDAY_ONE_TIME_COL_TOTAL_DONATED || null,
  platform: () => process.env.MONDAY_ONE_TIME_COL_PLATFORM || null,
};

export async function createOneTimeDonationItem(donor: CreateDonorInput): Promise<string> {
  // Monday email column requires { text, email } - both required per API docs
  const emailColId = oneTimeCols.email();
  const oneTimeStatusLabel = mapOneTimeStatusLabel(donor.status);
  const columnValuesObj: Record<string, unknown> = {
    [emailColId]: { text: donor.email, email: donor.email },
    [oneTimeCols.date]: dateColVal(donor.firstDonationDate),
    [oneTimeCols.amount]: donor.amount,
  };
  const oneTimeStatusColId = oneTimeCols.status();
  if (oneTimeStatusColId && oneTimeStatusLabel) {
    columnValuesObj[oneTimeStatusColId] = { label: oneTimeStatusLabel };
  }
  const columnValues = JSON.stringify(columnValuesObj);

  const mutation = `
    mutation ($boardId: ID!, $name: String!, $columnValues: JSON!) {
      create_item(board_id: $boardId, item_name: $name, column_values: $columnValues) {
        id
      }
    }
  `;

  const data = (await mondayRequest(mutation, {
    boardId: process.env.MONDAY_BOARD_ONE_TIME,
    name: donor.status === 'failed'
      ? `[FAILED] ${donor.name || donor.email}`
      : (donor.name || donor.email),
    columnValues,
  })) as { create_item: { id: string } };

  return data.create_item.id;
}

/**
 * Searches the One-Time board for an existing parent donor item by email.
 * Returns the item ID if found, null otherwise.
 */
export async function findOneTimeDonorByEmail(email: string): Promise<string | null> {
  if (boardEmails && !boardEmails.oneTime.has(normalizeEmail(email))) return null;
  const emailColId = oneTimeCols.email();
  const query = `
    query ($boardId: ID!, $email: String!) {
      items_page_by_column_values(
        limit: 1
        board_id: $boardId
        columns: [{ column_id: "${emailColId}", column_values: [$email] }]
      ) {
        items { id }
      }
    }
  `;

  const data = (await mondayRequest(query, {
    boardId: process.env.MONDAY_BOARD_ONE_TIME,
    email,
  })) as { items_page_by_column_values: { items: { id: string }[] } };

  const items = data.items_page_by_column_values?.items ?? [];
  return items.length > 0 ? items[0].id : null;
}

/**
 * Creates a parent donor item in the One-Time board.
 * The item represents the donor (not a single donation).
 * Actual donations are stored as subitems.
 * Also fills Date/Amount/Currency from the first donation for display.
 */
export async function createOneTimeDonorParentItem(donor: {
  email: string;
  name?: string | null;
  date?: string;
  amount?: string | number;
  currency?: string;
  totalDonated?: number;
  platform?: string;
}): Promise<string> {
  const emailColId = oneTimeCols.email();
  const colVals: Record<string, unknown> = {
    [emailColId]: { text: donor.email, email: donor.email },
  };
  if (donor.date) colVals[oneTimeCols.date] = dateColVal(donor.date);
  if (donor.amount != null) colVals[oneTimeCols.amount] = Number(donor.amount);
  if (donor.currency) colVals['text_mm1tk2x8'] = donor.currency;
  const totalCol = oneTimeCols.totalDonated();
  if (totalCol && donor.totalDonated != null) colVals[totalCol] = donor.totalDonated;
  const platformCol = oneTimeCols.platform();
  if (platformCol && donor.platform) colVals[platformCol] = donor.platform;
  const columnValues = JSON.stringify(colVals);

  const mutation = `
    mutation ($boardId: ID!, $name: String!, $columnValues: JSON!) {
      create_item(board_id: $boardId, item_name: $name, column_values: $columnValues) {
        id
      }
    }
  `;

  const data = (await mondayRequest(mutation, {
    boardId: process.env.MONDAY_BOARD_ONE_TIME,
    name: donor.name || donor.email,
    columnValues,
  })) as { create_item: { id: string } };

  boardEmails?.oneTime.add(normalizeEmail(donor.email));
  subitemBoards.set(data.create_item.id, 'oneTime');
  return data.create_item.id;
}

const subitemCols = {
  monthly: { date: 'date0', amount: 'numeric_mm1r4h80', currency: 'text_mm1rvmyd', status: 'text_mm1rzyms' },
  oneTime: { date: 'date0', amount: 'numeric_mm1rzvm9', currency: 'text_mm1rvdwf', status: 'text_mm1r5s4v' },
};

/**
 * Creates a donation subitem under a parent donor item.
 * Detects the board type by checking the parent item's board.
 */
export async function createDonationSubitem(
  parentItemId: string,
  donation: {
    date: string;
    amount: string | number;
    currency: string;
    status: string;
    /** e.g. "PayPal Monthly" or "Hyp One-time"; appended to the subitem name */
    kind?: string;
  },
): Promise<string> {
  const name =
    `${donation.date} | ${donation.amount} ${donation.currency} | ${donation.status}` +
    (donation.kind ? ` | ${donation.kind}` : '');

  const boardType = await detectSubitemBoard(parentItemId);
  const sc = subitemCols[boardType];

  const columnValues = JSON.stringify({
    [sc.date]: { date: donation.date },
    [sc.amount]: Number(donation.amount),
    [sc.currency]: donation.currency,
    [sc.status]: donation.status,
  });

  const mutation = `
    mutation ($parentItemId: ID!, $name: String!, $columnValues: JSON!) {
      create_subitem(parent_item_id: $parentItemId, item_name: $name, column_values: $columnValues) {
        id
      }
    }
  `;

  const data = (await mondayRequest(mutation, {
    parentItemId,
    name,
    columnValues,
  })) as { create_subitem: { id: string } };

  return data.create_subitem.id;
}

/** Board type per row, so it is asked once per process (rows never change boards). */
const subitemBoards = new Map<string, 'monthly' | 'oneTime'>();

async function detectSubitemBoard(parentItemId: string): Promise<'monthly' | 'oneTime'> {
  const known = subitemBoards.get(parentItemId);
  if (known) return known;
  const query = `query { items(ids: [${parentItemId}]) { board { id } } }`;
  const data = (await mondayRequest(query)) as { items: { board: { id: string } }[] };
  const boardId = data.items?.[0]?.board?.id;
  const board = boardId === process.env.MONDAY_BOARD_ONE_TIME ? 'oneTime' : 'monthly';
  if (boardId) subitemBoards.set(parentItemId, board);
  return board;
}

export async function updateOneTimeParentItem(
  itemId: string,
  updates: {
    date?: string;
    amount?: string | number;
    currency?: string;
    totalDonated?: number;
    platform?: string;
  },
): Promise<void> {
  const columnValues: Record<string, unknown> = {};
  if (updates.date) columnValues[oneTimeCols.date] = dateColVal(updates.date);
  if (updates.amount != null) columnValues[oneTimeCols.amount] = Number(updates.amount);
  if (updates.currency) columnValues[oneTimeCols.currency] = updates.currency;
  const totalCol = oneTimeCols.totalDonated();
  if (totalCol && updates.totalDonated != null) columnValues[totalCol] = updates.totalDonated;
  const platformCol = oneTimeCols.platform();
  if (platformCol && updates.platform) columnValues[platformCol] = updates.platform;

  if (Object.keys(columnValues).length === 0) return;

  const mutation = `
    mutation ($boardId: ID!, $itemId: ID!, $columnValues: JSON!) {
      change_multiple_column_values(board_id: $boardId, item_id: $itemId, column_values: $columnValues) { id }
    }
  `;

  await mondayRequest(mutation, {
    boardId: process.env.MONDAY_BOARD_ONE_TIME,
    itemId,
    columnValues: JSON.stringify(columnValues),
  });
}

export async function updateDonorItem(itemId: string, updates: UpdateDonorInput): Promise<void> {
  const columnValues: Record<string, unknown> = {};

  if (updates.email) {
    columnValues[cols.email()] = updates.email;
  }
  if (updates.lastDonationDate) {
    columnValues[cols.lastDate()] = dateColVal(updates.lastDonationDate);
  }
  if (updates.status) {
    columnValues[cols.status()] = { label: updates.status };
  }
  if (updates.amount) {
    columnValues[cols.amount()] = updates.amount;
  }
  if (updates.totalDonated != null) {
    columnValues[cols.totalDonated()] = updates.totalDonated;
  }
  if (updates.platform) {
    columnValues[cols.platform()] = updates.platform;
  }

  if (Object.keys(columnValues).length === 0) return;

  const mutation = `
    mutation ($boardId: ID!, $itemId: ID!, $columnValues: JSON!) {
      change_multiple_column_values(
        board_id: $boardId
        item_id: $itemId
        column_values: $columnValues
      ) {
        id
      }
    }
  `;

  await mondayRequest(mutation, {
    boardId: process.env.MONDAY_MASTER_BOARD_ID,
    itemId,
    columnValues: JSON.stringify(columnValues),
  });
}

// ── Helpers for merging donor rows (one row per donor across Monday) ─────────────

export interface DonationSubitem {
  id: string;
  name: string;
  date: string;
  amount: string;
  currency: string;
  status: string;
}

/** Reads all donation subitems of a parent item (either board). */
export async function getDonationSubitems(parentItemId: string): Promise<DonationSubitem[]> {
  const boardType = await detectSubitemBoard(parentItemId);
  const sc = subitemCols[boardType];
  const query = `
    query ($ids: [ID!]) {
      items(ids: $ids) {
        subitems {
          id
          name
          column_values(ids: ["${sc.date}", "${sc.amount}", "${sc.currency}", "${sc.status}"]) { id text }
        }
      }
    }
  `;
  const data = (await mondayRequest(query, { ids: [parentItemId] })) as {
    items: { subitems: { id: string; name: string; column_values: { id: string; text: string | null }[] }[] | null }[];
  };
  return (data.items?.[0]?.subitems ?? []).map(s => {
    const v = (id: string) => s.column_values.find(c => c.id === id)?.text ?? '';
    return { id: s.id, name: s.name, date: v(sc.date), amount: v(sc.amount), currency: v(sc.currency), status: v(sc.status) };
  });
}

/**
 * Date / amount / currency stored on a One-time board row itself. Old rows from
 * before subitems existed hold their only donation here.
 */
export async function getOneTimeRowFields(itemId: string): Promise<{ date: string; amount: string; currency: string }> {
  const query = `
    query ($ids: [ID!]) {
      items(ids: $ids) {
        column_values(ids: ["${oneTimeCols.date}", "${oneTimeCols.amount}", "${oneTimeCols.currency}"]) { id text }
      }
    }
  `;
  const data = (await mondayRequest(query, { ids: [itemId] })) as {
    items: { column_values: { id: string; text: string | null }[] }[];
  };
  const cv = data.items?.[0]?.column_values ?? [];
  const v = (id: string) => cv.find(c => c.id === id)?.text ?? '';
  return { date: v(oneTimeCols.date), amount: v(oneTimeCols.amount), currency: v(oneTimeCols.currency) };
}

/** Archives an item (recoverable from the board's archive in Monday). */
export async function archiveItem(itemId: string): Promise<void> {
  await mondayRequest(`mutation ($id: ID!) { archive_item(item_id: $id) { id } }`, { id: itemId });
}

export interface BoardItemSummary {
  id: string;
  name: string;
  email: string;
  createdAt: string;
  subitemCount: number;
  date: string;
  amount: string;
  currency: string;
}

/** Lists every item of the master or one-time board with its email (cursor pagination). */
export async function listBoardItems(board: 'master' | 'oneTime'): Promise<BoardItemSummary[]> {
  const boardId = board === 'master' ? process.env.MONDAY_MASTER_BOARD_ID : process.env.MONDAY_BOARD_ONE_TIME;
  const emailCol = board === 'master' ? cols.email() : oneTimeCols.email();
  const dateCol = board === 'master' ? cols.firstDate() : oneTimeCols.date;
  const amountCol = board === 'master' ? cols.amount() : oneTimeCols.amount;
  const currencyCol = board === 'master' ? cols.currency() : oneTimeCols.currency;
  const fields = `
    id name created_at
    subitems { id }
    column_values(ids: ["${emailCol}", "${dateCol}", "${amountCol}", "${currencyCol}"]) { id text }
  `;
  type Page = { cursor: string | null; items: Array<{ id: string; name: string; created_at: string; subitems: { id: string }[] | null; column_values: { id: string; text: string | null }[] }> };

  const out: BoardItemSummary[] = [];
  let page: Page;
  const first = (await mondayRequest(
    `query ($b: [ID!]) { boards(ids: $b) { items_page(limit: 200) { cursor items { ${fields} } } } }`,
    { b: [boardId] },
  )) as { boards: { items_page: Page }[] };
  page = first.boards[0].items_page;
  for (;;) {
    for (const it of page.items) {
      const v = (id: string) => it.column_values.find(c => c.id === id)?.text ?? '';
      out.push({
        id: it.id,
        name: it.name,
        email: v(emailCol).trim().toLowerCase(),
        createdAt: it.created_at,
        subitemCount: it.subitems?.length ?? 0,
        date: v(dateCol),
        amount: v(amountCol),
        currency: v(currencyCol),
      });
    }
    if (!page.cursor) break;
    const next = (await mondayRequest(
      `query ($c: String!) { next_items_page(limit: 200, cursor: $c) { cursor items { ${fields} } } }`,
      { c: page.cursor },
    )) as { next_items_page: Page };
    page = next.next_items_page;
  }
  return out;
}

export interface DonorRow {
  id: string;
  email: string;
  currency: string;
  totalDonated: string;
  subitems: DonationSubitem[];
}

/** Every row of a board with its Total Donated and donation subitems. */
export async function listDonorRows(board: 'master' | 'oneTime'): Promise<DonorRow[]> {
  const isMaster = board === 'master';
  const boardId = isMaster ? process.env.MONDAY_MASTER_BOARD_ID : process.env.MONDAY_BOARD_ONE_TIME;
  const emailCol = isMaster ? cols.email() : oneTimeCols.email();
  const currencyCol = isMaster ? cols.currency() : oneTimeCols.currency;
  const totalCol = isMaster ? cols.totalDonated() : oneTimeCols.totalDonated();
  if (!totalCol) throw new Error(`Total Donated column of the ${board} board is not configured`);
  const sc = subitemCols[isMaster ? 'monthly' : 'oneTime'];
  const fields = `
    id
    column_values(ids: ["${emailCol}", "${currencyCol}", "${totalCol}"]) { id text }
    subitems { id name column_values(ids: ["${sc.date}", "${sc.amount}", "${sc.currency}", "${sc.status}"]) { id text } }
  `;
  type Values = { id: string; text: string | null }[];
  type Page = {
    cursor: string | null;
    items: { id: string; column_values: Values; subitems: { id: string; name: string; column_values: Values }[] | null }[];
  };
  const text = (values: Values, id: string) => values.find(c => c.id === id)?.text ?? '';

  const out: DonorRow[] = [];
  const first = (await mondayRequest(
    `query ($b: [ID!]) { boards(ids: $b) { items_page(limit: 50) { cursor items { ${fields} } } } }`,
    { b: [boardId] },
  )) as { boards: { items_page: Page }[] };
  let page = first.boards[0].items_page;
  for (;;) {
    for (const it of page.items) {
      out.push({
        id: it.id,
        email: text(it.column_values, emailCol).trim().toLowerCase(),
        currency: text(it.column_values, currencyCol).trim().toUpperCase(),
        totalDonated: text(it.column_values, totalCol),
        subitems: (it.subitems ?? []).map(s => ({
          id: s.id,
          name: s.name,
          date: text(s.column_values, sc.date),
          amount: text(s.column_values, sc.amount),
          currency: text(s.column_values, sc.currency),
          status: text(s.column_values, sc.status),
        })),
      });
    }
    if (!page.cursor) return out;
    const next = (await mondayRequest(
      `query ($c: String!) { next_items_page(limit: 50, cursor: $c) { cursor items { ${fields} } } }`,
      { c: page.cursor },
    )) as { next_items_page: Page };
    page = next.next_items_page;
  }
}

function mapOneTimeStatusLabel(status: CreateDonorInput['status']): string | null {
  if (!status) return null;
  switch (status) {
    case 'succeeded':
      return 'Succeeded';
    case 'failed':
      return 'Failed';
    case 'refunded':
      return 'Refunded';
    default:
      return null;
  }
}
