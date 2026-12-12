import type { LockedConnection, SqlConnection } from '../../../../../db/session-locks.ts';
import type { TargetRow, TargetStatus } from '../../../domain/target.ts';
import { targetStatus } from '../../../../../contracts/targets.js';
import { transactionOnClient } from '../../../../../db/transaction-on-client.ts';

export async function cancelRemovedAlias(client: SqlConnection, row: TargetRow, chatId: string | null) {
  if (!chatId) return false;
  const { rowCount } = await client.query(`DELETE FROM telegram_join_targets t WHERE id = $1 AND EXISTS (
    SELECT 1 FROM telegram_target_removals r WHERE r.chat_id = $2 AND (t.account IS NULL OR t.account = r.account)
      AND (r.status <> 'removed' OR t.created_at <= r.requested_at))`, [row.id, chatId]);
  return (rowCount ?? 0) > 0;
}

// An opaque invitation can identify the peer only after Telegram accepted a join.
// Keep the account lock while turning that late result into a durable departure.
type StaleJoin = TargetRow & {
  telegram_user_id: string; withdrawal: string; same_account: boolean; member_before: boolean; wanted: boolean;
};

export async function reconcileRemovedJoin(client: LockedConnection, id: string, chatId: string,
  status: TargetStatus, submitted: boolean): Promise<TargetRow | null> {
  const { rows: [stale] } = await client.query<StaleJoin>(`
    SELECT t.*, a.telegram_user_id, r.requested_at::text AS withdrawal,
      r.account = t.account AS same_account,
      EXISTS (SELECT 1 FROM telegram_join_targets other WHERE other.chat_id = r.chat_id AND other.id <> t.id
        AND ((other.account = t.account AND other.status IN ('joined','already_member','assigned','joining','awaiting_approval')
          AND (r.account <> t.account OR other.created_at > r.requested_at))
          OR (other.account IS NULL AND other.status = 'pending' AND other.created_at > r.requested_at))) AS wanted,
      EXISTS (SELECT 1 FROM telegram_memberships m JOIN telegram_membership_snapshots s USING (account)
        WHERE m.account = t.account AND m.chat_id = r.chat_id AND s.telegram_user_id = a.telegram_user_id
          AND s.synced_at <= t.assigned_from_queue_at) AS member_before
    FROM telegram_join_targets t JOIN telegram_accounts a ON a.account = t.account
    JOIN telegram_target_removals r ON r.chat_id = $2
    WHERE t.id = $1 AND (r.status <> 'removed' OR t.created_at <= r.requested_at)
      AND ((r.account = t.account AND r.telegram_user_id = a.telegram_user_id)
        OR (r.account <> t.account AND t.created_at <= r.requested_at AND t.assigned_from_queue_at >= r.requested_at))
    ORDER BY (r.account = t.account) DESC, r.requested_at DESC LIMIT 1`, [id, chatId]);
  if (!stale) return null;
  return transactionOnClient(client, async () => {
    await client.query('DELETE FROM telegram_join_targets WHERE id = $1', [id]);
    const row = { ...stale, chat_id: chatId, status: targetStatus.removed };
    if (stale.wanted) return row;
    // An old queue entry must never cause another session to leave a chat it already owned.
    const requestedHere = submitted || stale.status === targetStatus.awaitingApproval;
    if (!stale.same_account && (!requestedHere || stale.member_before)) return row;
    const { rows: [active] } = await client.query<Pick<TargetRow, 'id' | 'status' | 'failure_reason'>>(`SELECT id,status,failure_reason FROM telegram_target_removals
      WHERE account=$1 AND telegram_user_id=$2 AND chat_id=$3 AND status <> 'removed' LIMIT 1`,
    [stale.account, stale.telegram_user_id, chatId]);
    if (active) return { ...row, ...active };
    await client.query(`INSERT INTO telegram_target_removals
      (id, account, telegram_user_id, chat_id, target_kind, target_value, title, check_approval, requested_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [id, stale.account, stale.telegram_user_id, chatId,
      stale.target_kind, stale.target_value, stale.title, status === targetStatus.awaitingApproval, stale.withdrawal]);
    return { ...row, status: targetStatus.removing };
  });
}
