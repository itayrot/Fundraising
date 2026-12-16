import { and, eq, lt, ne, or } from 'drizzle-orm';
import { db } from './db';
import { syncState } from '../db/schema';

/** One lock for every job that writes donations to Monday. */
const LOCK_OPERATION = 'reconcile-lock';
// The holder refreshes the lock every minute (heartbeat), so a long PayPal history
// load keeps it. A lock not refreshed for this long belongs to a dead process.
// (Kept above the ~1h the one-off merge script holds it without a heartbeat.)
const LOCK_STALE_MS = 2 * 60 * 60 * 1000;
const LOCK_HEARTBEAT_MS = 60 * 1000;

async function acquireLock(): Promise<boolean> {
  await db
    .insert(syncState)
    .values({ operation: LOCK_OPERATION, status: 'idle', lastRun: new Date(0) })
    .onConflictDoNothing({ target: syncState.operation });
  const taken = await db
    .update(syncState)
    .set({ status: 'running', lastRun: new Date(), details: { pid: process.pid } })
    .where(
      and(
        eq(syncState.operation, LOCK_OPERATION),
        or(ne(syncState.status, 'running'), lt(syncState.lastRun, new Date(Date.now() - LOCK_STALE_MS))),
      ),
    )
    .returning({ id: syncState.id });
  return taken.length > 0;
}

/** Runs `fn` while holding the lock. Returns null when another job holds it. */
export async function withSyncLock<T>(fn: () => Promise<T>): Promise<T | null> {
  if (!(await acquireLock())) return null;
  const heartbeat = setInterval(() => {
    db.update(syncState)
      .set({ lastRun: new Date() })
      .where(and(eq(syncState.operation, LOCK_OPERATION), eq(syncState.status, 'running')))
      .catch(err => console.error('[sync-lock] Heartbeat failed:', err));
  }, LOCK_HEARTBEAT_MS);
  try {
    return await fn();
  } finally {
    clearInterval(heartbeat);
    await db.update(syncState).set({ status: 'idle' }).where(eq(syncState.operation, LOCK_OPERATION));
  }
}
