import { targetStatus } from '../contracts/targets.js';
import { recordJoinError } from '../db/join-failures.js';
import { mayInspect, noteInspectionLimit } from '../db/coverage-checks.js';
import { discoverInviteOwner } from '../telegram/invite-coverage.js';
import { failure, operationCodes } from './model.js';

export async function inspectTarget(client, row, account, reference, { accountName, readOnly, lockInspection }) {
  // A private invitation may reveal no peer ID until a member inspects it.
  // Hold this lock through the actual join so two aliases cannot both pass the check.
  await lockInspection(reference.kind);
  try {
    const current = await account.inspect(reference);
    if (reference.chatId && current.chatId && reference.chatId !== current.chatId) throw failure('FAILED_PRECONDITION');
    return current;
  } catch (error) {
    if (operationCodes.has(error.code)) await recordJoinError(client, row, error, accountName, readOnly);
    throw error;
  }
}

export async function resolveMembership(client, row, current, reference, { candidate, sessions, monitor, options }) {
  const chatId = current.chatId || reference.chatId;
  if (reference.kind !== 'invite_hash' || chatId) {
    return { chatId, owner: current.status === targetStatus.joined ? candidate : null };
  }

  async function lockOwner(session) {
    await options.lockAccount(session.accountName);
    if (monitor.targetAccount(session.accountName, client.signal).userId !== session.userId) throw failure('ABORTED');
  }
  let resolved;
  try {
    resolved = await discoverInviteOwner({
      reference, candidateName: candidate.accountName, monitor, sessions, signal: client.signal,
      canInspect: session => mayInspect(client, session),
      onRateLimit: async (session, error) => {
        await lockOwner(session);
        await noteInspectionLimit(client, session, error);
      },
    });
  } catch (error) {
    if (error.code === 'UNAVAILABLE') await recordJoinError(client, row, error, candidate.accountName, options.readOnly);
    throw error;
  }
  if (resolved.owner) await lockOwner(resolved.owner);
  return resolved;
}
