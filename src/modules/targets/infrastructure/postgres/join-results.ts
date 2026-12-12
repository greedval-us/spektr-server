import type { LockedConnection } from '../../../../db/session-locks.ts';
import type { TargetRow, TargetStatus } from '../../domain/target.ts';
import type { ClaimedJoin } from '../../ports/repository.ts';
import { failure } from '../../../../errors.js';
import { targetStatus } from '../../../../contracts/targets.js';
import { joinRetry, telegramConfig } from '../../../../config/telegram.js';
import { recordJoinError } from './join-failures.js';
import { reserveJoinAttempt } from './join-queue.js';
import { reconcileRemovedJoin } from './target-removals.js';

export async function saveJoinResult(client: LockedConnection, id: string, status: TargetStatus,
  chatId: string | null, submitted = false) {
  if (chatId && status !== targetStatus.joining) {
    const departure = await reconcileRemovedJoin(client, id, chatId, status, submitted);
    if (departure) return departure;
  }
  async function update(outcome: TargetStatus, peer: string | null, alias = false) {
    const { rows: [saved] } = await client.query<TargetRow>(`
      UPDATE telegram_join_targets SET status = $2, chat_id = coalesce($3, chat_id),
        approval_alias = $2 = 'awaiting_approval' AND ($5 OR (status = 'awaiting_approval' AND approval_alias)),
        membership_observed_at = CASE WHEN $2 IN ('joined', 'already_member') THEN now() ELSE membership_observed_at END,
        approval_requested_at = CASE WHEN $2 = 'awaiting_approval' THEN
          CASE WHEN status = 'awaiting_approval' THEN coalesce(approval_requested_at, created_at) ELSE clock_timestamp() END END,
        next_join_at = CASE WHEN $2 = 'awaiting_approval' THEN now() + $4 * interval '1 second' ELSE next_join_at END,
        failure_reason = CASE WHEN $2 = 'joining' THEN failure_reason END,
        join_failures = CASE WHEN $2 = 'joining' THEN join_failures ELSE 0 END
      WHERE id = $1 RETURNING *`, [id, outcome, peer || null, joinRetry.approvalPollSeconds, alias]);
    if (!saved) throw failure('ABORTED');
    return saved;
  }
  try {
    return await update(status, chatId);
  } catch (error) {
    if (!error || typeof error !== 'object' || !('code' in error) || error.code !== '23505' ||
        !('constraint' in error) || error.constraint !== 'telegram_join_targets_chat_id_key') throw error;
    // Two opaque invites can reveal the same peer after submission. Keep the
    // verified membership or outstanding request without reserving it twice.
    if (status === targetStatus.joined) return await update(targetStatus.alreadyMember, chatId);
    if (status === targetStatus.awaitingApproval) return await update(status, chatId, true);
    throw Object.assign(new Error('Peer already reserved.'), { code: 'ALREADY_EXISTS' });
  }
}

export function claimedJoinStore(client: LockedConnection, row: TargetRow, userId: string,
  intervalSeconds?: number): ClaimedJoin {
  return {
    save: (status, chatId, submitted) => saveJoinResult(client, row.id, status, chatId, submitted),
    recordError: error => recordJoinError(client, row, error),
    reserveAttempt: intervalSeconds ? () => reserveJoinAttempt(client, userId, intervalSeconds) : undefined,
    async confirmedApproval() {
      const membership = await client.query(`SELECT 1 FROM telegram_join_targets t
        JOIN telegram_memberships m ON (m.account, m.chat_id) = (t.account, t.chat_id)
        JOIN telegram_membership_snapshots s ON s.account = m.account AND s.telegram_user_id = $2
        WHERE t.id = $1 AND s.scan_started_at >= coalesce(t.approval_requested_at, t.created_at)
          AND s.synced_at >= now() - $3 * interval '1 millisecond'`, [row.id, userId, telegramConfig.membershipFreshnessMs]);
      return (membership.rowCount ?? 0) > 0;
    },
  };
}
