import { Api } from 'teleproto';
import type { Restriction } from '../modules/matches/ports/history.ts';
import { accountRestriction, rpcErrorName } from './group-errors.js';

type Reason = Restriction['reason'];
export type Restrictions = Map<string, Reason>;

const operations = new Map<string, 'join' | 'cleanup'>([
  [Api.channels.JoinChannel.className, 'join'],
  [Api.messages.ImportChatInvite.className, 'join'],
  [Api.channels.LeaveChannel.className, 'cleanup'],
  [Api.messages.DeleteChatUser.className, 'cleanup'],
  [Api.messages.DeleteHistory.className, 'cleanup'],
]);

export function shouldRefreshRestrictions(method: string) {
  return operations.has(method);
}

export function restrictionFor(method: string, error: unknown): Restriction | undefined {
  const reason = accountRestriction(error);
  if (!reason) return;
  // This error concerns one peer. Preserve the account freeze without denying unrelated reads.
  return { method: rpcErrorName(error) === 'FROZEN_PARTICIPANT_MISSING' ? 'account' : method, reason };
}

export function rememberRestriction(restrictions: Restrictions, method: string, reason: Reason) {
  if (restrictions.get(method) !== 'FROZEN_METHOD_INVALID') restrictions.set(method, reason);
}

export function deniedReason(restrictions: ReadonlyMap<string, Reason>, method: string): Reason | undefined {
  const operation = operations.get(method);
  if (!operation) return restrictions.get(method);
  let denied = restrictions.get(method);
  for (const reason of restrictions.values()) {
    if (reason === 'FROZEN_METHOD_INVALID') return reason;
    if (operation === 'join') denied = reason;
  }
  return denied;
}
