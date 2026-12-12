import type { CleanupDialog, CleanupJob, CleanupLease, DialogCleanup, DialogOutcome } from '../ports/cleanup.ts';
import { cleanupReasons } from '../../../contracts/transport.js';
import { telegramConfig } from '../../../config/telegram.js';
import { errorCode, failure } from '../../../errors.js';

const stopCleanup = new Set(['UNAVAILABLE', 'ABORTED', 'RESOURCE_EXHAUSTED', 'DEADLINE_EXCEEDED']);

type Outcome = { result: DialogOutcome; code?: string };

async function cleanDialog<D extends CleanupDialog>(cleanup: DialogCleanup<D>, original: D, current: D | undefined,
  check: () => void): Promise<Outcome> {
  if (original.owned || original.unsupported || (current && current.kind !== original.kind)) return { result: 'blocked' };
  if (!current) return { result: original.kind === 'private' ? 'removed' : 'left' };
  try {
    return { result: await cleanup.remove(current, original.topId, check) };
  } catch (error) {
    const code = errorCode(error) ?? 'FAILED_PRECONDITION';
    if (stopCleanup.has(code)) throw error;
    return { result: 'failed', code };
  }
}

async function cleanPreviewedDialogs<D extends CleanupDialog>(cleanup: DialogCleanup<D>, dialogs: D[],
  lease: CleanupLease, check: () => void) {
  check();
  // Changes since the preview must not expand the set of confirmed dialogs.
  const current = new Map((await cleanup.list(check)).map(dialog => [dialog.peerId, dialog]));
  let incomplete = false;
  for (const original of dialogs) {
    check();
    const { result, code } = await cleanDialog(cleanup, original, current.get(original.peerId), check);
    if (result === 'failed' || result === 'blocked') incomplete = true;
    await lease.record(original.peerId, result, code);
  }
  return incomplete;
}

async function collectResult<D extends CleanupDialog>({
  accountName, plan, cleanup, lease, refreshMemberships, isCurrent,
}: CleanupJob<D>) {
  let live = null;
  let reason = '';
  let retryAfterSeconds = 0;
  let incomplete = false;
  function check() {
    lease.check();
    if (!isCurrent()) throw failure('ABORTED');
  }
  try {
    incomplete = await cleanPreviewedDialogs(cleanup, plan.dialogs, lease, check);
    check();
    const current = await cleanup.list(check);
    check();
    live = current;
    if (incomplete || live.length) reason = cleanupReasons.remaining;
    if (!await refreshMemberships(accountName, plan.userId)) {
      incomplete = true;
      reason = cleanupReasons.sync;
    }
  } catch (error) {
    incomplete = true;
    if (error && typeof error === 'object' && 'code' in error && error.code === 'RESOURCE_EXHAUSTED') {
      retryAfterSeconds = 'retryAfterSeconds' in error && typeof error.retryAfterSeconds === 'number' && error.retryAfterSeconds > 0
        ? error.retryAfterSeconds : telegramConfig.defaultFloodWaitSeconds;
      reason = cleanupReasons.limited;
    } else {
      reason = cleanupReasons.interrupted;
    }
  }
  return { live, reason, retryAfterSeconds, incomplete };
}

export async function executeCleanup<D extends CleanupDialog>(job: CleanupJob<D>) {
  const { lease } = job;
  try {
    const result = await collectResult(job);
    await lease.finish(result);
  } finally {
    await lease.release();
  }
}
