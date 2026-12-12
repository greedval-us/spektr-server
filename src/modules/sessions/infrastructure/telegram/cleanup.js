import { telegramRpc } from '../../../../config/telegram.js';
import { Api, utils } from 'teleproto';
import { safeError } from '../../../targets/infrastructure/telegram/targets.js';

export function createDialogCleanup(client, requireActive) {
  async function list(check = () => {}) {
    const rows = new Map();
    try {
      requireActive();
      for await (const dialog of client.iterDialogs({ includeCommunities: true })) {
        check();
        requireActive();
        const { entity, inputEntity } = dialog;
        const peerId = String(dialog.id);
        const channel = entity instanceof Api.Channel || entity instanceof Api.ChannelForbidden;
        const kind = channel ? (entity.megagroup || entity.gigagroup ? 'supergroup' : 'channel')
          : BigInt(peerId) < 0n ? 'group' : 'private';
        rows.set(peerId, {
          peerId, kind, inputEntity, owned: Boolean(entity.creator),
          unsupported: !(entity instanceof Api.User || entity instanceof Api.Channel || entity instanceof Api.Chat),
          left: Boolean(entity.left || entity.deactivated || entity.migratedTo),
          topId: dialog.dialog?.topMessage ?? dialog.message?.id ?? 0,
        });
      }
      requireActive();
      return [...rows.values()];
    } catch (error) {
      throw safeError(error);
    }
  }

  async function remove(dialog, topId, check = () => {}) {
    if (dialog.owned || dialog.unsupported) return 'blocked';
    const peer = dialog.inputEntity;
    function checkDispatch() {
      check();
      requireActive();
    }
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
      if (error?.errorMessage === 'USER_CREATOR') return 'blocked';
      throw safeError(error);
    }
  }

  return { list, remove };
}
