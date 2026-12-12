import { isOperationError } from '../../domain/target.ts';
import { telegramConfig } from '../../../../config/telegram.js';

// Per-monitor waits protect read-only probes until the server's persisted wait
// is visible. Key by Telegram user ID so reconnecting under a name can't reset it.
/** @type {WeakMap<object, Map<string, number>>} */
const waitsByMonitor = new WeakMap();

function unavailable() {
  return Object.assign(new Error('Could not verify membership for this invitation.'), {
    code: 'UNAVAILABLE', retryable: true,
  });
}

/** @param {Partial<import('../../ports/accounts.ts').InviteChecks> & {
 * reference: import('../../domain/target.ts').TargetReference, candidateName: string,
 * sessions: import('../../domain/target.ts').Session[], signal: AbortSignal,
 * monitor: import('../telegram-gateway.ts').TelegramMonitor
 * }} options */
export async function discoverInviteOwner({ reference, candidateName, monitor, sessions, signal, canInspect, onRateLimit }) {
  let waits = waitsByMonitor.get(monitor);
  if (!waits) {
    waits = new Map();
    waitsByMonitor.set(monitor, waits);
  }

  for (const session of sessions) {
    const { accountName, userId } = session;
    if (accountName === candidateName) continue;
    if ((waits.get(userId) ?? 0) > Date.now() || (canInspect && !await canInspect(session))) throw unavailable();
    waits.delete(userId);
    try {
      const account = monitor.targetAccount(accountName, signal);
      if (account.userId !== userId) throw unavailable();
      const { status, chatId } = await account.inspect(reference);
      if (monitor.targetAccount(accountName, signal).userId !== userId) throw unavailable();
      if (status !== 'not_joined' && status !== 'joined') throw unavailable();
      if (typeof chatId === 'string' && /^-[1-9]\d*$/.test(chatId)) {
        return { chatId, owner: status === 'joined' ? { accountName, userId } : null };
      }
      if (status !== 'not_joined' || chatId !== '') throw unavailable();
    } catch (error) {
      if (isOperationError(error) && error.code === 'RESOURCE_EXHAUSTED') {
        const seconds = typeof error.retryAfterSeconds === 'number' && Number.isSafeInteger(error.retryAfterSeconds) && error.retryAfterSeconds > 0
          ? error.retryAfterSeconds : telegramConfig.defaultFloodWaitSeconds;
        const until = error.accountAtCapacity && !onRateLimit ? Infinity : Date.now() + seconds * 1000;
        waits.set(userId, until);
        if (onRateLimit) await onRateLimit(session, error);
      }
      // This uncertainty belongs to the inspected account; the candidate has
      // made no join request and must not inherit somebody else's Telegram limit.
      throw unavailable();
    }
  }
  return { chatId: '', owner: null };
}
