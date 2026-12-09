import { joinRetry, telegramConfig } from '../config/telegram.js';
import { reconcileRemovedJoin } from './target-removals.js';

export async function saveJoinResult(client, id, status, chatId, submitted = false) {
  if (chatId && status !== 'joining') {
    const departure = await reconcileRemovedJoin(client, id, chatId, status, submitted);
    if (departure) return departure;
  }
  function update(outcome, peer, alias = false) {
    return client.query(`
      UPDATE telegram_join_targets SET status = $2, chat_id = coalesce($3, chat_id),
        approval_alias = $2 = 'awaiting_approval' AND ($5 OR (status = 'awaiting_approval' AND approval_alias)),
        membership_observed_at = CASE WHEN $2 IN ('joined', 'already_member') THEN now() ELSE membership_observed_at END,
        approval_requested_at = CASE WHEN $2 = 'awaiting_approval' THEN
          CASE WHEN status = 'awaiting_approval' THEN coalesce(approval_requested_at, created_at) ELSE clock_timestamp() END END,
        next_join_at = CASE WHEN $2 = 'awaiting_approval' THEN now() + $4 * interval '1 second' ELSE next_join_at END,
        failure_reason = CASE WHEN $2 = 'joining' THEN failure_reason END,
        join_failures = CASE WHEN $2 = 'joining' THEN join_failures ELSE 0 END
      WHERE id = $1 RETURNING *`, [id, outcome, peer || null, joinRetry.approvalPollSeconds, alias]);
  }
  try {
    return (await update(status, chatId)).rows[0];
  } catch (error) {
    if (error.code !== '23505' || error.constraint !== 'telegram_join_targets_chat_id_key') throw error;
    // Two opaque invites can reveal the same peer after submission. Keep the
    // verified membership or outstanding request without reserving it twice.
    if (status === 'joined') return (await update('already_member', chatId)).rows[0];
    if (status === 'awaiting_approval') return (await update(status, chatId, true)).rows[0];
    throw Object.assign(new Error('Peer already reserved.'), { code: 'ALREADY_EXISTS' });
  }
}

export async function checkApproval(client, row, account) {
  if (row.chat_id) {
    const membership = await client.query(`SELECT 1 FROM telegram_join_targets t
      JOIN telegram_memberships m ON (m.account, m.chat_id) = (t.account, t.chat_id)
      JOIN telegram_membership_snapshots s ON s.account = m.account AND s.telegram_user_id = $2
      WHERE t.id = $1 AND s.scan_started_at >= coalesce(t.approval_requested_at, t.created_at)
        AND s.synced_at >= now() - $3 * interval '1 millisecond'`, [row.id, account.userId, telegramConfig.membershipFreshnessMs]);
    if (membership.rowCount) return saveJoinResult(client, row.id, 'joined', row.chat_id);
  }
  // An old public username can be reassigned. Only a private invite identifies
  // the same peer if its numeric ID was never recorded with the request.
  if (!row.chat_id && row.target_kind === 'username') {
    return saveJoinResult(client, row.id, 'awaiting_approval', null);
  }
  const result = await account.inspect({ kind: row.target_kind, value: row.target_value, chatId: row.chat_id ?? '' });
  if (row.chat_id && result.chatId && row.chat_id !== result.chatId) {
    throw Object.assign(new Error('The reference now points to another chat.'), { code: 'INVALID_ARGUMENT' });
  }
  const confirmed = result.status === 'joined' && result.chatId;
  return saveJoinResult(client, row.id, confirmed ? 'joined' : 'awaiting_approval', result.chatId);
}
