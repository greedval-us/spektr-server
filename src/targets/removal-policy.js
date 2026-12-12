import { targetStatus } from '../contracts/targets.js';
import { removalRetry, telegramConfig } from '../config/telegram.js';

const temporary = new Set(['UNAVAILABLE', 'DEADLINE_EXCEEDED', 'ABORTED', 'CANCELLED']);

function pending(reason = null, delay = removalRetry.approvalPollSeconds) {
  return { status: reason ? targetStatus.removeFailed : targetStatus.removing, delay, reason };
}

export function removalOutcome(result, awaitingApproval = false) {
  switch (result) {
    case 'absent': return awaitingApproval ? pending() : { status: targetStatus.removed };
    case 'left': return { status: targetStatus.removed };
    case 'waiting': return pending();
    case 'owner': return pending('owner');
    case 'blocked': return pending('restricted');
    case 'identity_conflict': return pending('identity_conflict');
    default: return pending(null, removalRetry.retrySeconds);
  }
}

export function removalFailure(error) {
  let reason = null;
  if (error.retryable === false) {
    reason = error.code === 'PERMISSION_DENIED' ? 'restricted' : 'failed';
  } else if (!error.retryable && !temporary.has(error.code)) {
    throw error;
  }
  if (error.code === 'RESOURCE_EXHAUSTED') {
    return { ...pending(reason, error.retryAfterSeconds || telegramConfig.defaultFloodWaitSeconds), blockAccount: true };
  }
  return pending(reason, error.retryAfterSeconds || removalRetry.retrySeconds);
}
