import { operationCodes } from './model.js';

export function createTargetQueue({ connectedSessions, refreshSessionMemberships, processRemoval, reconcileShared,
  onMembershipsChanged, reserve, join }) {
  return async function processNext() {
    const online = connectedSessions();
    // Keep even a single idle account up to date if Telegram missed a push.
    for (const session of online) refreshSessionMemberships?.(session);
    if (await processRemoval() || (online.length > 1 && await reconcileShared(online))) {
      // These paths can remove membership rows without publishing a new dialog snapshot.
      await onMembershipsChanged?.();
      return true;
    }
    const work = await reserve();
    if (!work) return false;
    try {
      await join(work);
    } catch (error) {
      // Classified Telegram failures have already updated the durable schedule.
      // Disconnection, contention or a new pause before claim keep the reservation.
      if (!operationCodes.has(error.code)) throw error;
    }
    return true;
  };
}
