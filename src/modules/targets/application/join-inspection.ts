import { targetStatus } from '../../../contracts/targets.js';
import { failure } from '../../../errors.js';
import { isOperationError, targetReference, type Inspection, type Membership, type Session,
  type TargetRow } from '../domain/target.ts';
import type { TelegramAccount, TelegramGateway } from '../ports/accounts.ts';
import type { LockedTarget } from '../ports/repository.ts';

export async function inspectTarget(store: LockedTarget, row: TargetRow, account: TelegramAccount): Promise<Inspection> {
  const reference = targetReference(row);
  // Keep the invitation lock through submission so two aliases cannot pass the same check.
  await store.lockInspection(reference.kind);
  try {
    const current = await account.inspect(reference);
    if (reference.chatId && current.chatId && reference.chatId !== current.chatId) throw failure('FAILED_PRECONDITION');
    return current;
  } catch (error) {
    if (isOperationError(error)) await store.recordError(row, error);
    throw error;
  }
}

export async function resolveMembership(store: LockedTarget, row: TargetRow, current: Inspection,
  gateway: TelegramGateway, candidate: Session, sessions: Session[], probes: Session[] = []): Promise<Membership> {
  const reference = targetReference(row);
  const chatId = current.chatId || reference.chatId;
  const opaque = reference.kind === 'invite_hash' && !chatId;
  if (!opaque && (!probes.length || current.status === targetStatus.joined)) {
    return { chatId, owner: current.status === targetStatus.joined ? candidate : null };
  }

  async function lockOwner(session: Session) {
    await store.lockAccount(session.accountName);
    const account = gateway.account(session.accountName, store.signal);
    if (account.userId !== session.userId) throw failure('ABORTED');
  }
  let resolved: Membership = { chatId, owner: null };
  try {
    async function inspect(others: Session[]) {
      return gateway.discoverOwner(reference, candidate, others, store.signal, {
        canInspect: session => store.mayInspect(session),
        onRateLimit: async (session, error) => {
          await lockOwner(session);
          await store.noteLimit(session, error);
        },
      });
    }
    if (opaque) resolved = await inspect(sessions);
    // A broken GetDialogs must never be interpreted as an empty membership list.
    // Verify every missing snapshot using the original reference under the inspection lock.
    for (const session of probes) {
      if (resolved.owner) break;
      if (!resolved.chatId) throw failure('UNAVAILABLE');
      const check = await inspect([session]);
      if (check.chatId !== resolved.chatId) throw failure('UNAVAILABLE');
      if (check.owner) resolved = check;
    }
  } catch (error) {
    if (!probes.length && isOperationError(error) && error.code === 'UNAVAILABLE') await store.recordError(row, error);
    throw error;
  }
  if (resolved.owner) await lockOwner(resolved.owner);
  return resolved;
}
