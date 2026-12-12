import { targetRpc } from '../config/telegram.js';
import { createDialogCleanup } from '../modules/sessions/infrastructure/telegram/cleanup.js';
import { readMembershipDetails } from '../modules/sessions/infrastructure/telegram/membership-details.js';
import { leaveGroup } from '../modules/targets/infrastructure/telegram/leave-group.js';
import { createTargetMembership } from '../modules/targets/infrastructure/telegram/targets.js';
import { readDialogMemberships } from './dialog-membership.js';

export function createAccountAdapter(entry, { signal, requireActive, active, onMembershipChange }) {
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
