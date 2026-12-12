// @ts-check
/** @import { TelegramConnection } from '../../../../telegram/types.ts' */
/** @import { CleanupDialog } from './types.ts' */
import { telegramRpc } from '../../../../config/telegram.js';
import { Api, utils } from 'teleproto';
import { rpcErrorName, safeError } from '../../../../telegram/group-errors.js';

/** @param {TelegramConnection} client @param {() => void} requireActive */
export function createDialogCleanup(client, requireActive) {
  /** @param {() => void} [check] */
  async function list(check = () => {}) {
    /** @type {Map<string, CleanupDialog>} */
    const rows = new Map();
    try {
      requireActive();
      for await (const dialog of client.iterDialogs({ includeCommunities: true })) {
        check();
        requireActive();
        const { entity, inputEntity } = dialog;
        if (!entity) throw new Error('Missing Telegram dialog entity.');
        const peerId = String(dialog.id);
        const channel = entity instanceof Api.Channel || entity instanceof Api.ChannelForbidden;
        const kind = channel ? (entity.megagroup || ('gigagroup' in entity && entity.gigagroup) ? 'supergroup' : 'channel')
          : BigInt(peerId) < 0n ? 'group' : 'private';
        const top = dialog.dialog && 'topMessage' in dialog.dialog ? dialog.dialog.topMessage : undefined;
        rows.set(peerId, {
          peerId, kind, inputEntity, owned: Boolean('creator' in entity && entity.creator),
          unsupported: !(entity instanceof Api.User || entity instanceof Api.Channel || entity instanceof Api.Chat),
          left: Boolean(('left' in entity && entity.left) || ('deactivated' in entity && entity.deactivated) ||
            ('migratedTo' in entity && entity.migratedTo)),
          topId: top ?? dialog.message?.id ?? 0,
        });
      }
      requireActive();
      return [...rows.values()];
    } catch (error) {
      throw safeError(error);
    }
  }

  /**
   * @param {CleanupDialog} dialog @param {number} topId @param {() => void} [check]
   * @returns {Promise<'blocked' | 'left' | 'removed'>}
   */
  async function remove(dialog, topId, check = () => {}) {
    if (dialog.owned || dialog.unsupported) return 'blocked';
    const peer = dialog.inputEntity;
    function checkDispatch() {
      check();
      requireActive();
    }
    /** @template {Api.AnyRequest} R @param {R} request @returns {Promise<R["__response"]>} */
    function invoke(request) {
      checkDispatch();
      // The account lock can be lost while a previous request occupies the queue.
      const send = () => client.invoke(request, undefined, telegramRpc);
      return client.withDispatchCheck ? client.withDispatchCheck(checkDispatch, send) : send();
    }
    try {
      if (dialog.kind === 'channel' || dialog.kind === 'supergroup') {
        if (dialog.left) return 'blocked';
        await invoke(new Api.channels.LeaveChannel({ channel: utils.getInputChannel(peer) }));
        return 'left';
      }
      if (dialog.kind === 'group' && !dialog.left) {
        if (!('chatId' in peer)) return 'blocked';
        await invoke(new Api.messages.DeleteChatUser({
          chatId: peer.chatId, userId: new Api.InputUserSelf(), revokeHistory: false,
        }));
      }
      // Zero means unbounded in MTProto. Never delete messages arriving after the preview.
      if (topId <= 0) return 'blocked';
      let result;
      do {
        result = await invoke(new Api.messages.DeleteHistory({ peer, maxId: topId, revoke: false, justClear: false }));
      } while (result.offset > 0);
      return dialog.kind === 'private' ? 'removed' : 'left';
    } catch (error) {
      if (rpcErrorName(error) === 'USER_CREATOR') return 'blocked';
      throw safeError(error);
    }
  }

  return { list, remove };
}
