import { telegramConfig } from '../config/telegram.js';
import { failure } from '../errors.js';

const stopCleanup = new Set(['UNAVAILABLE', 'ABORTED', 'RESOURCE_EXHAUSTED', 'DEADLINE_EXCEEDED']);

function existingOutcome(original, current) {
  if (original.owned || original.unsupported || (current && current.kind !== original.kind)) return 'blocked';
  if (!current) return original.kind === 'private' ? 'removed' : 'left';
}

async function cleanDialog(cleanup, original, current, check) {
  const outcome = existingOutcome(original, current);
  if (outcome) return { result: outcome };
  try {
    return { result: await cleanup.remove(current, original.topId, check) };
  } catch (error) {
    if (stopCleanup.has(error.code)) throw error;
    return { result: 'failed', code: error.code || 'FAILED_PRECONDITION' };
  }
}

async function cleanPreviewedDialogs(cleanup, dialogs, lease, check) {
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

async function collectResult({ accountName, plan, cleanup, lease, refreshMemberships, isCurrent }) {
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
    if (incomplete || live.length) reason = 'Часть диалогов осталась в аккаунте. Проверьте список.';
    if (!await refreshMemberships(accountName, plan.userId)) {
      incomplete = true;
      reason = 'Не удалось обновить список групп и каналов.';
    }
  } catch (error) {
    incomplete = true;
    if (error.code === 'RESOURCE_EXHAUSTED') {
      retryAfterSeconds = error.retryAfterSeconds || telegramConfig.defaultFloodWaitSeconds;
      reason = 'Telegram ограничил частоту запросов. Повторите очистку позже.';
    } else {
      reason = 'Очистка прервана. Проверьте диалоги перед повторной очисткой.';
    }
  }
  return { live, reason, retryAfterSeconds, incomplete };
}

export async function executeCleanup(job) {
  const { lease } = job;
  try {
    const result = await collectResult(job);
    await lease.finish(result);
  } finally {
    await lease.release();
  }
}
