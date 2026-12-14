import { Api, utils } from 'teleproto';
import { historyKey } from '../../domain/history-position.ts';
import { isVisitorRestriction } from './discussion-receipts.js';
import { rpcErrorName } from '../../../../telegram/group-errors.js';
import type { Invoke } from '../../../../telegram/types.ts';
import type { Snapshot, Visitor } from '../../ports/history.ts';
import type { Unread } from './types.ts';

const inaccessibleTargets = new Set([
  'USERNAME_INVALID', 'USERNAME_NOT_OCCUPIED', 'INVITE_HASH_INVALID', 'INVITE_HASH_EXPIRED', 'USER_BANNED_IN_CHANNEL',
]);

export function visitorAccessDenied(error: unknown) {
  return isVisitorRestriction(error) || inaccessibleTargets.has(rpcErrorName(error));
}

export function previewActive(expires: number) {
  return expires * 1000 > Date.now();
}

// A valid link is not proof of read access. Request only the timeline Telegram
// exposes to this identity, and never treat a preview as membership.
export async function visitorHistory(invoke: Invoke, target: Visitor, snapshot: Snapshot): Promise<Unread[]> {
  const { chatId, kind, value } = target;
  let entity: Api.TypeChat | undefined;
  let expires: number | undefined;
  if (kind === 'username') {
    const result = await invoke(new Api.contacts.ResolveUsername({ username: value }));
    if (!(result.peer instanceof Api.PeerChannel) || utils.getPeerId(result.peer) !== chatId) return [];
    entity = result.chats.find(c => c instanceof Api.Channel && utils.getPeerId(c) === chatId);
  } else {
    const invite = await invoke(new Api.messages.CheckChatInvite({ hash: value }));
    if (!(invite instanceof Api.ChatInvitePeek) || !previewActive(invite.expires)) return [];
    entity = invite.chat;
    expires = invite.expires;
  }
  if (!(entity instanceof Api.Channel) || utils.getPeerId(entity) !== chatId ||
      !entity.left || entity.min || entity.monoforum || entity.noforwards ||
      entity.accessHash == null || entity.bannedRights?.viewMessages) return [];
  const saved = snapshot.cursors.get(historyKey(chatId));
  const since = Math.max(snapshot.startedAt, target.since);
  // Visitors have no dialog top. Stop at the first short page.
  return [{ entity, visitor: target, joinedAt: since, cursor: saved ?? 0,
    ...(expires === undefined ? {} : { expires }),
    ...(saved === undefined ? { initialSince: since } : {}) }];
}
