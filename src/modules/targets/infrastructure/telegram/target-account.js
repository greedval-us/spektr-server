import { targetRpc } from '../../../../config/telegram.js';
import { createDialogCleanup } from '../../../sessions/infrastructure/telegram/cleanup.js';
import { leaveGroup } from './leave-group.js';
import { readMembershipDetails } from '../../../sessions/infrastructure/telegram/membership-details.js';
import { createTargetMembership, readDialogMemberships } from './targets.js';

export function createTargetAccount(entry, { signal, requireActive, active, onMembershipChange }) {
  const { client, name, userId } = entry;
  function invoke(request) {
    requireActive();
    return client.invoke(request, undefined, signal ? { ...targetRpc, signal } : targetRpc);
  }
  const membership = createTargetMembership(invoke);
  return {
    userId, inspect: membership.inspect,
    wakeReader() { if (active(entry)) entry.reader?.wake(); },
    async join(target, beforeJoin) {
      const result = await membership.join(target, beforeJoin);
      if (result.status === 'joined' && active(entry)) {
        entry.reader?.wake();
        onMembershipChange?.({ accountName: name, userId });
      }
      return result;
    },
    cleanup: createDialogCleanup(client, requireActive),
    leaveGroup: (chatId, beforeLeave) => leaveGroup(client, requireActive, invoke, chatId, beforeLeave),
    getMembershipDetails: chatId => readMembershipDetails(client, invoke, chatId),
    listMemberships: () => readDialogMemberships(client, requireActive),
  };
}
