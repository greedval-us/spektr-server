import { Api, utils } from 'teleproto';
import { safeError } from './group-errors.js';

export function isGroup(chat) {
  return chat instanceof Api.Chat || chat instanceof Api.Channel;
}

export function dialogMembership(entity) {
  if (!isGroup(entity) || entity.left || entity.deactivated || entity.migratedTo || entity.monoforum) return null;
  const chatId = utils.getPeerId(entity);
  return {
    chatId, title: entity.title || chatId,
    username: entity.username || entity.usernames?.find(alias => alias.active)?.username || '',
    kind: entity instanceof Api.Channel && !entity.megagroup && !entity.gigagroup ? 'channel' : 'group',
  };
}

export async function readDialogMemberships(client, requireActive) {
  const memberships = new Map();
  try {
    requireActive();
    // With no folder or limit, Teleproto pages through both regular and archived dialogs.
    for await (const { entity } of client.iterDialogs({ ignoreMigrated: true, includeCommunities: true })) {
      requireActive();
      const membership = dialogMembership(entity);
      if (membership) memberships.set(membership.chatId, membership);
    }
    requireActive();
    return [...memberships.values()];
  } catch (error) {
    throw safeError(error);
  }
}
