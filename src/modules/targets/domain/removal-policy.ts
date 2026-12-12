import { isOperationError } from './target.ts';
import { targetStatus } from '../../../contracts/targets.js';
import { removalRetry, telegramConfig } from '../../../config/telegram.js';

export type RemovalRetry = {
  status: typeof targetStatus.removing | typeof targetStatus.removeFailed;
  reason: 'restricted' | 'failed' | 'identity_conflict' | 'owner' | null;
  delay: number;
  blockAccount?: boolean;
};
type Outcome = RemovalRetry | { status: typeof targetStatus.removed };

const temporary = new Set(['UNAVAILABLE', 'DEADLINE_EXCEEDED', 'ABORTED', 'CANCELLED']);

function pending(reason: RemovalRetry['reason'] = null, delay: number = removalRetry.approvalPollSeconds): RemovalRetry {
  return { status: reason ? targetStatus.removeFailed : targetStatus.removing, delay, reason };
}

export function removalOutcome(result: string, awaitingApproval = false): Outcome {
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

export function removalFailure(error: unknown): RemovalRetry {
  if (!isOperationError(error)) throw error;
  let reason: RemovalRetry['reason'] = null;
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
