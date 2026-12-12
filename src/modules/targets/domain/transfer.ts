import { isCovered, isScheduled, targetStatus } from '../../../contracts/targets.js';
import { isPublicUsername } from '../../../contracts/telegram.js';
import type { TargetRow } from './target.ts';

export type TransferChat = { chat_id: string; title: string; username: string | null; fromSnapshot?: boolean };
export type OwnedTarget = Pick<TargetRow, 'status' | 'chat_id'> & { title: string; departed: boolean };
export type TransferTarget = TargetRow & { membership_observed_at: Date | null; created_at: Date };
export type TransferPlan = { tryUsername: boolean; row: TransferTarget | undefined };

export function chatsForTransfer(owned: OwnedTarget[], memberships: TransferChat[]) {
  const chats = new Map<string, TransferChat>();
  for (const { chat_id, title, status, departed } of owned) {
    if (chat_id && (isScheduled(status) || (isCovered(status) && !departed))) {
      chats.set(chat_id, { chat_id, title, username: null });
    }
  }
  for (const membership of memberships) {
    const username = isPublicUsername(membership.username) ? membership.username : null;
    chats.set(membership.chat_id, { ...membership, username, fromSnapshot: true });
  }
  return chats.values();
}

// Prefer a reservation, then the current public name, then a verified invitation.
// Keep a fallback in case the public name moves between selection and insertion.
export function planTransfer(chat: TransferChat, candidates: TransferTarget[], publicNameTaken: boolean): TransferPlan {
  const reservation = candidates.find(row => row.chat_id === chat.chat_id && isScheduled(row.status));
  const named = candidates.find(row => row.target_kind === 'username' && row.target_value === chat.username);
  if (reservation || named) return { tryUsername: false, row: reservation ?? named };
  const row = candidates.find(candidate => candidate.target_kind === 'invite_hash')
    ?? candidates.find(candidate => candidate.target_kind === 'username' && !chat.fromSnapshot)
    ?? candidates.find(candidate => candidate.target_kind === 'chat_id');
  return { tryUsername: Boolean(chat.username && !publicNameTaken), row };
}

// Only detached or unknown references can be written in bulk. A reservation,
// ambiguous username or multiple aliases requires reconciliation under lock.
export function independentTransfers(chats: TransferChat[], known: TransferTarget[]) {
  const byPeer = Map.groupBy(known, row => row.chat_id);
  const names = new Map(known.filter(row => row.target_kind === 'username').map(row => [row.target_value, row]));
  const incoming = Map.groupBy(chats, chat => chat.username);
  const batch = [];
  for (const chat of chats) {
    const { chat_id, username, title } = chat;
    if (username && (incoming.get(username)?.length ?? 0) > 1) continue;
    const candidates = byPeer.get(chat_id) ?? [];
    const [target] = candidates;
    if (candidates.length > 1 || (target && (target.status !== targetStatus.left || target.account))) continue;
    if (username && names.has(username) && names.get(username) !== target) continue;
    const plan = planTransfer(chat, candidates, false);
    if (target && (plan.tryUsername || !plan.row)) continue;
    const kind = target?.target_kind ?? (username ? 'username' : 'chat_id');
    const value = target?.target_value ?? username ?? chat_id;
    const status = kind === 'chat_id' ? targetStatus.needsInvite : targetStatus.pending;
    batch.push({ id: target?.id, chat_id, title, kind, value, status });
  }
  return batch;
}
