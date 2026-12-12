import { isOperationError, type TargetRow, type TargetStatus } from './target.ts';
import { isCovered, targetStatus } from '../../../contracts/targets.js';
import { removalRetry, telegramConfig } from '../../../config/telegram.js';

export type RemovalRetry = {
  status: typeof targetStatus.removing | typeof targetStatus.removeFailed;
  reason: 'restricted' | 'failed' | 'identity_conflict' | 'owner' | null;
  delay: number;
  blockAccount?: boolean;
};
type Outcome = RemovalRetry | { status: typeof targetStatus.removed };

const temporary = new Set(['UNAVAILABLE', 'DEADLINE_EXCEEDED', 'ABORTED', 'CANCELLED']);
const uncertain = new Set<TargetStatus>([targetStatus.joining, targetStatus.awaitingApproval]);

type Alias = { status: TargetStatus; approval_check_failed: boolean };

// One peer may be known through several invitations. Confirmed membership
// takes precedence over any outstanding approval checks on those aliases.
export function planDeparture(row: Pick<TargetRow, 'account' | 'chat_id' | 'status'>,
  aliases: readonly Alias[], hasMembership: boolean) {
  if (!row.account) return null;
  const confirmed = hasMembership || isCovered(row.status) || aliases.some(alias => isCovered(alias.status));
  const pendingApproval = aliases.some(alias => uncertain.has(alias.status) || alias.approval_check_failed);
  const failedWithPeer = row.status === targetStatus.failed && row.chat_id !== null;
  if (!confirmed && !pendingApproval && !uncertain.has(row.status) && !failedWithPeer) return null;
  return { account: row.account, checkApproval: pendingApproval && !confirmed };
}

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
