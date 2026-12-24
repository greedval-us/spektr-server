/** @import { AccountContext, ActiveEntry, Invoke } from './types.ts' */
import { targetRpc, telegramRpc } from '../config/telegram.js';
import { createDialogCleanup } from '../modules/sessions/infrastructure/telegram/cleanup.js';
import { readMembershipDetails } from '../modules/sessions/infrastructure/telegram/membership-details.js';
import { leaveGroup } from '../modules/targets/infrastructure/telegram/leave-group.js';
import { createTargetMembership } from '../modules/targets/infrastructure/telegram/targets.js';
import { hasDialogMembership, readDialogMemberships } from './dialog-membership.js';

/** @param {ActiveEntry} entry @param {AccountContext} context */
export function createAccountAdapter(entry, { signal, requireActive, active, onMembershipChange }) {
  const { client, name, userId } = entry;
  /** @param {import('teleproto').Api.ApiCallOptions} options @returns {Invoke} */
  function invoker(options) {
    return request => {
      requireActive();
      return client.invoke(request, undefined, signal ? { ...options, abortSignal: signal } : options);
    };
  }
  const invoke = invoker(targetRpc);
  const membership = createTargetMembership(invoke);
  return {
    userId, inspect: membership.inspect,
    wakeReader() { if (active(entry)) entry.reader?.wake(); },
    /** @param {import('../modules/targets/domain/target.ts').TargetReference} target @param {() => Promise<boolean>} [beforeJoin] */
    async join(target, beforeJoin) {
      const run = () => membership.join(target, beforeJoin);
      const result = await (client.withDispatchCheck ? client.withDispatchCheck(requireActive, run, 'join') : run());
      if (result.status === 'joined' && active(entry)) {
        entry.reader?.wake();
        onMembershipChange?.({ accountName: name, userId });
      }
      return result;
    },
    cleanup: createDialogCleanup(client, requireActive),
    /** @param {string} chatId @param {() => Promise<boolean | void>} [beforeLeave] */
    leaveGroup: (chatId, beforeLeave) => leaveGroup(client, requireActive, invoke, chatId, beforeLeave),
    /** @param {string} chatId */
    getMembershipDetails(chatId) {
      const read = () => readMembershipDetails(client, invoker(telegramRpc), chatId);
      return client.withDispatchCheck ? client.withDispatchCheck(requireActive, read, 'interactive') : read();
    },
    /** @param {string} chatId */
    hasMembership: chatId => hasDialogMembership(client, requireActive, chatId),
    /** @param {() => boolean} [requested] */
    listMemberships(requested = () => false) {
      const read = () => readDialogMemberships(client, requireActive);
      return client.withDispatchCheck
        ? client.withDispatchCheck(requireActive, read, () => requested() ? 'interactive' : 'background')
        : read();
    },
  };
}
