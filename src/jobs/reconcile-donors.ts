import 'dotenv/config';
import { eq, and, isNull, isNotNull, not, like } from 'drizzle-orm';
import { db } from '../lib/db';
import { transactions, webhookLog, syncState, customerRegistry } from '../db/schema';
import { upsertDonor, ensureDonorPending } from '../lib/donor-service';
import { checkWebhookHealth } from '../lib/alert';
import { withSyncLock } from '../lib/sync-lock';
import { MondayRateLimitError, preloadBoardEmails } from '../lib/monday';
import { displayCutoff } from '../lib/display-window';
import type { NormalizedTransaction, Currency, Platform } from '../types';

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const API_DELAY = 1500;
// Above this many pending donations (history load), read the boards' emails once up front
const BULK_RUN = 200;

/**
 * Reconciles unprocessed transactions against webhook_log to build donor_map
 * and sync with Monday.com.
 *
 * For each transaction where monday_tx_item_id IS NULL:
 *   1. Resolve real email: check webhook_log by transaction_id, then by agreement_id
 *   2. Succeeded → upsert donor_map + Monday, mark transaction as reconciled
 *   3. Failed recurring → mark donor as Pending in Monday, mark as reconciled
 *   4. Failed one-time → create one-time row in Monday + mark as reconciled
 *
 * Uses mondayTxItemId as the "reconciled" marker:
 *   - NULL      = not yet reconciled
 *   - 0         = reconciled, no Monday item created (failed / one-time)
 *   - positive  = Monday item ID (recurring: donor item; one-time: N/A, stored as 0)
 */
export async function runReconcileDonors(): Promise<{ processed: number; errors: number }> {
  const result = await withSyncLock(reconcileUnlocked);
  if (!result) {
    console.log('[reconcile] Another reconcile run is still in progress - skipping');
    return { processed: 0, errors: 0 };
  }
  return result;
}

async function reconcileUnlocked(): Promise<{
  processed: number;
  errors: number;
}> {
  let processed = 0;
  let errors = 0;
  // Set when Monday refuses calls: the rest stays pending for a later run
  let stopped = false;

  // ── 1. Succeeded transactions ────────────────────────────────────────────────

  const succeeded = await db
    .select()
    .from(transactions)
    .where(
      and(
        isNull(transactions.mondayTxItemId),
        eq(transactions.status, 'succeeded'),
      ),
    )
    .orderBy(transactions.transactionDate);

  console.log(`[reconcile] Found ${succeeded.length} unreconciled succeeded transaction(s)`);

  // Last pending donation per donor (any kind / recurring), see the skip below
  const cutoff = displayCutoff();
  const lastPending = new Map<string, number>();
  succeeded.forEach((t, i) => {
    lastPending.set(t.email, i);
    if (t.isRecurring) lastPending.set(`${t.email} recurring`, i);
  });

  if (succeeded.length > BULK_RUN) await preloadBoardEmails();

  for (const [index, tx] of succeeded.entries()) {
    try {
      // PayPal history older than the Monday window gets no subitem. When the same
      // donor has a later donation in this run, that one updates the row and its
      // Total Donated (which counts this one too), so Monday is not called here.
      const coveredBy = lastPending.get(tx.isRecurring ? `${tx.email} recurring` : tx.email) ?? index;
      if (tx.platform === 'paypal' && coveredBy > index && tx.transactionDate < new Date(`${cutoff}T00:00:00Z`)) {
        await db.update(transactions).set({ mondayTxItemId: 0 }).where(eq(transactions.id, tx.id));
        processed++;
        continue;
      }

      const isSynthetic = tx.email.endsWith('@noemail.hyp');
      let resolvedEmail: string | null;

      if (!isSynthetic) {
        resolvedEmail = tx.email;
      } else {
        const nationalId = tx.email.replace('@noemail.hyp', '');
        resolvedEmail = await resolveEmail(tx.transactionId, tx.agreementId ?? null, nationalId);
      }

      if (!resolvedEmail) {
        console.log(`[reconcile] Skipping ${tx.transactionId} - no real email found yet`);
        continue;
      }

      // Update email in DB BEFORE calling upsertDonor so getDonorStats sees this transaction
      if (tx.email !== resolvedEmail) {
        await db.update(transactions).set({ email: resolvedEmail }).where(eq(transactions.id, tx.id));
      }

      const normalized: NormalizedTransaction = {
        transactionId: tx.transactionId,
        email: resolvedEmail,
        name: tx.name ?? '',
        amount: tx.amount,
        currency: tx.currency as Currency,
        platform: tx.platform as Platform,
        status: 'succeeded',
        isRecurring: tx.isRecurring,
        agreementId: tx.agreementId ?? null,
        transactionDate: tx.transactionDate,
        rawPayload: tx.rawPayload,
      };

      const mondayItemId = await upsertDonor(normalized);

      await db
        .update(transactions)
        .set({ mondayTxItemId: mondayItemId || 0 })
        .where(eq(transactions.id, tx.id));

      console.log(`[reconcile] Processed ${tx.transactionId} for ${resolvedEmail} (${tx.isRecurring ? 'recurring' : 'one-time'}, mondayItem=${mondayItemId})`);
      processed++;
      await delay(API_DELAY);
    } catch (err) {
      console.error(`[reconcile] Error processing ${tx.transactionId}:`, err);
      errors++;
      if (err instanceof MondayRateLimitError) {
        stopped = true;
        break;
      }
    }
  }

  // ── 2. Failed recurring → mark donor as Pending ──────────────────────────────

  const failedRecurring = await db
    .select()
    .from(transactions)
    .where(
      and(
        isNull(transactions.mondayTxItemId),
        eq(transactions.status, 'failed'),
        eq(transactions.isRecurring, true),
      ),
    )
    .orderBy(transactions.transactionDate);

  console.log(`[reconcile] Found ${failedRecurring.length} unreconciled failed recurring transaction(s)`);

  for (const tx of stopped ? [] : failedRecurring) {
    try {
      const isSynthetic = tx.email.endsWith('@noemail.hyp');
      let resolvedEmail: string | null;

      if (!isSynthetic) {
        resolvedEmail = tx.email;
      } else {
        const nationalId = tx.email.replace('@noemail.hyp', '');
        resolvedEmail = await resolveEmail(tx.transactionId, tx.agreementId ?? null, nationalId);
      }

      if (!resolvedEmail) {
        console.log(`[reconcile] Skipping failed recurring ${tx.transactionId} - no real email found yet`);
        continue;
      }

      // Update email in DB BEFORE processing so donor lookups are consistent
      if (tx.email !== resolvedEmail) {
        await db.update(transactions).set({ email: resolvedEmail }).where(eq(transactions.id, tx.id));
      }

      const normalized: NormalizedTransaction = {
        transactionId: tx.transactionId,
        email: resolvedEmail,
        name: tx.name ?? '',
        amount: tx.amount,
        currency: tx.currency as Currency,
        platform: tx.platform as Platform,
        status: 'failed',
        isRecurring: true,
        agreementId: tx.agreementId ?? null,
        transactionDate: tx.transactionDate,
        rawPayload: tx.rawPayload,
      };

      await ensureDonorPending(resolvedEmail, normalized);

      await db
        .update(transactions)
        .set({ mondayTxItemId: 0 })
        .where(eq(transactions.id, tx.id));

      console.log(`[reconcile] Marked/Created Pending: ${resolvedEmail} (tx: ${tx.transactionId})`);
      processed++;
      await delay(API_DELAY);
    } catch (err) {
      console.error(`[reconcile] Error on failed recurring ${tx.transactionId}:`, err);
      errors++;
      if (err instanceof MondayRateLimitError) {
        stopped = true;
        break;
      }
    }
  }

  // ── 3. Failed one-time → create row in one-time Monday board ─────────────────

  const failedOneTime = await db
    .select()
    .from(transactions)
    .where(
      and(
        isNull(transactions.mondayTxItemId),
        eq(transactions.status, 'failed'),
        eq(transactions.isRecurring, false),
      ),
    )
    .orderBy(transactions.transactionDate);

  console.log(`[reconcile] Found ${failedOneTime.length} unreconciled failed one-time transaction(s)`);

  for (const tx of stopped ? [] : failedOneTime) {
    try {
      const isSynthetic = tx.email.endsWith('@noemail.hyp');
      let resolvedEmail: string | null;

      if (!isSynthetic) {
        resolvedEmail = tx.email;
      } else {
        const nationalId = tx.email.replace('@noemail.hyp', '');
        resolvedEmail = await resolveEmail(tx.transactionId, tx.agreementId ?? null, nationalId);
      }

      if (!resolvedEmail) {
        console.log(`[reconcile] Skipping failed one-time ${tx.transactionId} - no real email found yet`);
        continue;
      }

      // Update email in DB BEFORE processing so donor lookups are consistent
      if (tx.email !== resolvedEmail) {
        await db.update(transactions).set({ email: resolvedEmail }).where(eq(transactions.id, tx.id));
      }

      const normalized: NormalizedTransaction = {
        transactionId: tx.transactionId,
        email: resolvedEmail,
        name: tx.name ?? '',
        amount: tx.amount,
        currency: tx.currency as Currency,
        platform: tx.platform as Platform,
        status: 'failed',
        isRecurring: false,
        agreementId: tx.agreementId ?? null,
        transactionDate: tx.transactionDate,
        rawPayload: tx.rawPayload,
      };

      await upsertDonor(normalized);

      await db
        .update(transactions)
        .set({ mondayTxItemId: 0 })
        .where(eq(transactions.id, tx.id));

      console.log(`[reconcile] Logged failed one-time in Monday: ${resolvedEmail} (tx: ${tx.transactionId})`);
      processed++;
      await delay(API_DELAY);
    } catch (err) {
      console.error(`[reconcile] Error on failed one-time ${tx.transactionId}:`, err);
      errors++;
      if (err instanceof MondayRateLimitError) {
        stopped = true;
        break;
      }
    }
  }

  if (stopped) console.log('[reconcile] Monday refuses more calls, the rest stays pending for a later run');

  // ── 4. Webhook health check ──────────────────────────────────────────────────

  try {
    await checkWebhookHealth();
  } catch (err) {
    console.error('[reconcile] Webhook health check failed:', err);
  }

  // ── 5. Persist run state ─────────────────────────────────────────────────────

  await db
    .insert(syncState)
    .values({
      operation: 'reconcile-donors',
      lastRun: new Date(),
      status: errors === 0 ? 'ok' : 'partial',
      details: { processed, errors },
    })
    .onConflictDoUpdate({
      target: syncState.operation,
      set: {
        lastRun: new Date(),
        status: errors === 0 ? 'ok' : 'partial',
        details: { processed, errors },
      },
    });

  console.log(`[reconcile] Done - processed: ${processed}, errors: ${errors}`);
  return { processed, errors };
}

/**
 * Resolves the real donor email from webhook_log and fallbacks.
 *
 * Priority:
 *  1. Exact match by transaction_id (payment-page donation captured in real time)
 *  2. Match by agreement_id (first payment of a recurring agreement)
 *  3. Match by user_id / national_id (recurring monthly charge - nationalId in CSV = UserId in webhook)
 *  4. customer_registry (manually imported CRM / spreadsheet)
 *  5. Older transactions with same agreement_id (pre go-live donors)
 */
async function resolveEmail(
  transactionId: string,
  agreementId: string | null,
  nationalId: string | null,
): Promise<string | null> {
  // 1. Exact match by transaction ID
  const [byTxId] = await db
    .select({ email: webhookLog.email })
    .from(webhookLog)
    .where(
      and(
        eq(webhookLog.transactionId, transactionId),
        isNotNull(webhookLog.email),
      ),
    )
    .limit(1);

  if (byTxId?.email) return byTxId.email;

  // 2. Match by agreement ID
  if (agreementId) {
    const [byAgreement] = await db
      .select({ email: webhookLog.email })
      .from(webhookLog)
      .where(
        and(
          eq(webhookLog.agreementId, agreementId),
          isNotNull(webhookLog.email),
        ),
      )
      .orderBy(webhookLog.receivedAt)
      .limit(1);

    if (byAgreement?.email) return byAgreement.email;
  }

  // 3. Match by UserId (nationalId in CSV = UserId sent in webhook)
  if (nationalId) {
    const [byUserId] = await db
      .select({ email: webhookLog.email })
      .from(webhookLog)
      .where(
        and(
          eq(webhookLog.userId, nationalId),
          isNotNull(webhookLog.email),
        ),
      )
      .orderBy(webhookLog.receivedAt)
      .limit(1);

    if (byUserId?.email) return byUserId.email;
  }

  // 4. Fallback: customer_registry (manually imported CRM / spreadsheet)
  if (nationalId) {
    const [fromRegistry] = await db
      .select({ email: customerRegistry.email })
      .from(customerRegistry)
      .where(eq(customerRegistry.nationalId, nationalId))
      .limit(1);

    if (fromRegistry?.email) {
      console.log(`[reconcile] Resolved email from customer_registry for nationalId ${nationalId}`);
      return fromRegistry.email;
    }
  }

  // 5. Match by agreement_id in older transactions (donors who joined before webhooks were logged)
  if (agreementId) {
    const [byOlderTx] = await db
      .select({ email: transactions.email })
      .from(transactions)
      .where(
        and(
          eq(transactions.agreementId, agreementId),
          not(like(transactions.email, '%@noemail.hyp')),
        ),
      )
      .limit(1);

    if (byOlderTx?.email) return byOlderTx.email;
  }

  return null;
}

// Allow running directly: `npm run job:reconcile`
if (require.main === module) {
  runReconcileDonors()
    .then(result => {
      console.log('[reconcile] Result:', result);
      process.exit(0);
    })
    .catch(err => {
      console.error('[reconcile] Fatal:', err);
      process.exit(1);
    });
}
