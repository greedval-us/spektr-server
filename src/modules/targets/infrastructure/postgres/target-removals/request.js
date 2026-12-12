import { targetStatus, isCovered } from '../../../../../contracts/targets.js';
import { lockKeys, lockSql } from '../../../../../db/lock-keys.js';
import { lockMembershipPublication } from '../../../../../db/memberships.js';
import { failure } from '../../../../../errors.js';
import { transaction } from '../../../../../db/pool.js';

const uncertain = new Set([targetStatus.joining, targetStatus.awaitingApproval]);
const isRemote = status => uncertain.has(status) || isCovered(status);

async function lock(client, key) {
  const result = await client.query(`SELECT pg_try_advisory_xact_lock(${lockSql.key}) AS acquired`, [key]);
  if (!result.rows[0].acquired) throw failure('ABORTED');
}

async function lockMembershipIdentity(client, { accountName, expectedUserId }) {
  await lock(client, lockKeys.account(accountName));
  await lockMembershipPublication(client, accountName);
  // The account name may have been reused while the confirmation was open.
  // Check the snapshot even for a retry, before touching a previous departure.
  const snapshot = await client.query(`SELECT 1 FROM telegram_membership_snapshots s
    LEFT JOIN telegram_accounts a USING (account)
    WHERE s.account = $1 AND s.telegram_user_id = $2
      AND (a.account IS NULL OR a.telegram_user_id = s.telegram_user_id) FOR SHARE OF s`,
  [accountName, expectedUserId]);
  if (!snapshot.rowCount) throw failure('ABORTED');
}

function checkSelection(row, { expectedAccountName, expectedChatId, expectedUserId }) {
  if ((expectedUserId !== undefined && expectedUserId !== row.telegram_user_id) ||
      (expectedAccountName !== undefined && expectedAccountName !== (row.account ?? '')) ||
      (expectedChatId !== undefined && expectedChatId !== (row.chat_id ?? ''))) throw failure('ABORTED');
}

async function existing(client, id, account, chatId, request) {
  const { rows: [job] } = await client.query(`SELECT id,status,account,chat_id,telegram_user_id FROM telegram_target_removals
    WHERE id = $1 OR (account = $2 AND chat_id = $3 AND status <> 'removed')
    ORDER BY id DESC LIMIT 1 FOR UPDATE`, [id, account, chatId]);
  if (!job) return;
  checkSelection(job, request);
  if (job.status === targetStatus.removeFailed) {
    await client.query("UPDATE telegram_target_removals SET status = 'removing', failure_reason=NULL, next_attempt_at = now() WHERE id = $1", [job.id]);
    return { id: job.id, status: targetStatus.removing };
  }
  return { id: job.id, status: job.status };
}

async function resolveTarget(client, { id, accountName, chatId }) {
  if (id) {
    const { rows: [row] } = await client.query('SELECT * FROM telegram_join_targets WHERE id = $1 FOR UPDATE', [id]);
    return row;
  }
  const { rows: [membership] } = await client.query(`SELECT m.*, s.telegram_user_id FROM telegram_memberships m
    JOIN telegram_membership_snapshots s USING (account) WHERE m.account = $1 AND m.chat_id = $2`, [accountName, chatId]);
  if (!membership) throw failure('NOT_FOUND');
  const { rows: [row] } = await client.query(`SELECT * FROM telegram_join_targets WHERE account = $1 AND
    (chat_id = $2 OR (chat_id IS NULL AND target_kind = 'username' AND target_value = lower($3 COLLATE "C")))
    ORDER BY (chat_id IS NOT NULL) DESC,id LIMIT 1 FOR UPDATE`, [accountName, chatId, membership.username]);
  return { ...row, account: accountName, chat_id: chatId, title: membership.title, status: targetStatus.joined,
    target_kind: row?.target_kind ?? 'chat_id', target_value: row?.target_value ?? chatId, telegram_user_id: membership.telegram_user_id };
}

async function forgetAliases(client, row) {
  const { rows } = await client.query(`SELECT id,status,approval_check_failed FROM telegram_join_targets WHERE id = $1
    OR (chat_id = $2 AND (account IS NULL OR account = $3))
    ORDER BY id FOR UPDATE`, [row.id, row.chat_id, row.account]);
  for (const alias of rows) await lock(client, lockKeys.target(alias.id));
  await client.query('DELETE FROM telegram_join_targets WHERE id = ANY($1::bigint[])', [rows.map(r => r.id)]);
  return rows;
}

export function requestTargetRemoval(pool, request) {
  return transaction(pool, async client => {
    // Joining by a second reference can reveal the peer only after Telegram replies.
    await lock(client, lockKeys.privateJoin);
    if (!request.id) await lockMembershipIdentity(client, request);
    const saved = await existing(client, request.id, request.accountName, request.chatId, request);
    if (saved) return saved;
    const row = await resolveTarget(client, request);
    if (!row) return { id: request.id, status: targetStatus.removed };
    checkSelection(row, request);
    if (request.id && row.account) await lock(client, lockKeys.account(row.account));
    const prior = row.chat_id && await existing(client, null, row.account, row.chat_id, request);
    const aliases = await forgetAliases(client, row);
    if (prior) return { id: request.id || prior.id, status: prior.status };
    const checkApproval = aliases.some(alias => uncertain.has(alias.status) || alias.approval_check_failed);
    const membership = row.account && row.chat_id && (await client.query(`SELECT s.telegram_user_id FROM telegram_memberships m
      JOIN telegram_membership_snapshots s USING (account) LEFT JOIN telegram_accounts a ON a.account=s.account
      WHERE m.account=$1 AND m.chat_id=$2 AND (a.account IS NULL OR a.telegram_user_id=s.telegram_user_id)`,
    [row.account, row.chat_id])).rows[0];
    const confirmed = Boolean(membership) || [row, ...aliases].some(alias => isCovered(alias.status));
    if (!row.account || !(checkApproval || confirmed || isRemote(row.status)
      || (row.status === targetStatus.failed && row.chat_id))) {
      return { id: row.id, status: targetStatus.removed };
    }
    const { rows: [identity] } = await client.query('SELECT telegram_user_id FROM telegram_accounts WHERE account = $1', [row.account]);
    if (identity && row.telegram_user_id && identity.telegram_user_id !== row.telegram_user_id) throw failure('FAILED_PRECONDITION');
    const userId = identity?.telegram_user_id ?? row.telegram_user_id ?? membership?.telegram_user_id;
    if (!userId) throw failure('FAILED_PRECONDITION');
    if (!identity) {
      const linked = await client.query(`INSERT INTO telegram_accounts (account,telegram_user_id,accepts_joins)
        VALUES ($1,$2,true) ON CONFLICT DO NOTHING`, [row.account, userId]);
      if (!linked.rowCount) throw failure('FAILED_PRECONDITION');
    }
    const { rows: [result] } = await client.query(`INSERT INTO telegram_target_removals
      (id,account,telegram_user_id,chat_id,target_kind,target_value,title,check_approval)
      VALUES (coalesce($1, nextval('telegram_join_targets_id_seq')), $2,$3,$4,$5,$6,$7,$8)
      RETURNING id,status`, [row.id, row.account, userId, row.chat_id, row.target_kind, row.target_value,
      row.title || '', checkApproval && !confirmed]);
    return result;
  });
}
