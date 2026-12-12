// @ts-check
/** @import { TargetRow, OperationError } from '../../domain/target.ts' */
import { targetStatus } from '../../../../contracts/targets.js';
import { joinRetry, telegramConfig } from '../../../../config/telegram.js';
import { GroupOperationError } from '../../../../telegram/group-errors.js';
import { transactionOnClient } from '../../../../db/transaction-on-client.ts';

/** @param {OperationError} error @param {boolean} retryable */
function failureReason(error, retryable) {
  if (error instanceof GroupOperationError && error.failureReason) return error.failureReason;
  if (error.accountAtCapacity) return 'capacity';
  if (error.code === 'RESOURCE_EXHAUSTED' && retryable) return 'telegram_wait';
  if (retryable) return 'temporary';
  if (['NOT_FOUND', 'INVALID_ARGUMENT'].includes(error.code)) return 'invalid_link';
  if (error.code === 'PERMISSION_DENIED') return 'restricted';
  return 'failed';
}

/**
 * @param {import('../../../../db/session-locks.ts').LockedConnection} client
 * @param {TargetRow} row
 * @param {OperationError} error
 */
export async function recordJoinError(client, row, error, accountName = row.account, readOnly = false) {
  const retryable = error.retryable ?? ['UNAVAILABLE', 'DEADLINE_EXCEEDED', 'ABORTED', 'CANCELLED'].includes(error.code);
  const reason = failureReason(error, retryable);
  const retryDelay = reason === 'telegram_wait'
    ? (error.retryAfterSeconds || telegramConfig.defaultFloodWaitSeconds)
    : Math.min(joinRetry.maxDelaySeconds, joinRetry.initialDelaySeconds * 2 ** Math.min(row.join_failures, 30));
  const checkingApproval = row.status === targetStatus.awaitingApproval;
  const delay = checkingApproval ? Math.max(joinRetry.approvalPollSeconds, retryDelay) : retryDelay;
  return transactionOnClient(client, async () => {
    if (reason === 'telegram_wait') {
      await client.query(`
        UPDATE telegram_accounts SET join_blocked_until = greatest(join_blocked_until, now() + $2 * interval '1 second')
        WHERE account = $1`, [accountName, retryDelay]);
    } else if (error.accountAtCapacity) {
      await client.query('UPDATE telegram_accounts SET accepts_joins = false, join_capacity_reached = true WHERE account = $1', [accountName]);
    }
    // A paused reader may check membership but cannot decide a terminal result for the writer.
    if (checkingApproval || retryable || !readOnly) {
      await client.query(`
        UPDATE telegram_join_targets SET join_failures = least(join_failures, 2147483646) + 1, failure_reason = $4,
          next_join_at = now() + $2 * interval '1 second',
          approval_check_failed = false,
          account = CASE WHEN $3 THEN account ELSE $5 END,
          status = CASE WHEN $3 THEN status ELSE 'failed' END
        WHERE id = $1 AND status = $6 AND account IS NOT DISTINCT FROM $7::text`,
      [row.id, delay, checkingApproval || retryable, reason, accountName, row.status, row.account]);
    }
  });
}
