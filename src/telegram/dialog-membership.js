/** @import { Membership } from '../shared/membership.ts' */
import { Api, utils } from 'teleproto';
import { safeError } from './group-errors.js';

/** @param {unknown} chat @returns {chat is Api.Chat | Api.Channel} */
export function isGroup(chat) {
  return chat instanceof Api.Chat || chat instanceof Api.Channel;
}

/** @param {unknown} entity @returns {Membership | null} */
export function dialogMembership(entity) {
  if (!isGroup(entity) || entity.left) return null;
  if (entity instanceof Api.Chat ? entity.deactivated || entity.migratedTo : entity.monoforum) return null;
  const chatId = utils.getPeerId(entity);
  return {
    chatId, title: entity.title || chatId,
    username: entity instanceof Api.Channel ? entity.username || entity.usernames?.find(alias => alias.active)?.username || '' : '',
    kind: entity instanceof Api.Channel && !entity.megagroup && !entity.gigagroup ? 'channel' : 'group',
  };
}

/** @param {import('teleproto').TelegramClient} client @param {() => void} requireActive */
async function* dialogMemberships(client, requireActive) {
  try {
    requireActive();
    // With no folder or limit, Teleproto pages through both regular and archived dialogs.
    for await (const { entity } of client.iterDialogs({ ignoreMigrated: true, includeCommunities: true })) {
      requireActive();
      const membership = dialogMembership(entity);
      if (membership) yield membership;
    }
    requireActive();
  } catch (error) {
    throw safeError(error);
  }
}

/** @param {import('teleproto').TelegramClient} client @param {() => void} requireActive */
export async function readDialogMemberships(client, requireActive) {
  /** @type {Map<string, Membership>} */
  const memberships = new Map();
  for await (const membership of dialogMemberships(client, requireActive)) {
    memberships.set(membership.chatId, membership);
  }
  return [...memberships.values()];
}

// A positive check may stop early. Only a complete scan establishes absence.
/** @param {import('teleproto').TelegramClient} client @param {() => void} requireActive @param {string} chatId */
export async function hasDialogMembership(client, requireActive, chatId) {
  for await (const membership of dialogMemberships(client, requireActive)) {
    if (membership.chatId === chatId) return true;
  }
  return false;
}
