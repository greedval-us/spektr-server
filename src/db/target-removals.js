import { transaction } from './pool.js';
import { lockMembershipPublication } from './memberships.js';

const uncertain = new Set(['joining', 'awaiting_approval']);
const remote = new Set(['joining', 'awaiting_approval', 'joined', 'already_member']);
const keyHash = "hashtextextended(current_schema() || $1::text, 0)";
const retrySeconds = 60;
const approvalPollSeconds = 900;

function failure(code) {
  return Object.assign(new Error(code), { code });
}

async function lock(client, key) {
  const result = await client.query(`SELECT pg_try_advisory_xact_lock(${keyHash}) AS acquired`, [key]);
  if (!result.rows[0].acquired) throw failure('ABORTED');
}

function checkSelection(row, { expectedAccountName, expectedChatId }) {
  if ((expectedAccountName !== undefined && expectedAccountName !== (row.account ?? '')) ||
      (expectedChatId !== undefined && expectedChatId !== (row.chat_id ?? ''))) throw failure('ABORTED');
}

async function existing(client, id, account, chatId, request) {
  const { rows: [job] } = await client.query(`SELECT id,status,account,chat_id FROM telegram_target_removals
    WHERE id = $1 OR (account = $2 AND chat_id = $3 AND status <> 'removed')
    ORDER BY id DESC LIMIT 1 FOR UPDATE`, [id, account, chatId]);
  if (!job) return;
  checkSelection(job, request);
  if (job.status === 'remove_failed') {
    await client.query("UPDATE telegram_target_removals SET status = 'removing', failure_reason=NULL, next_attempt_at = now() WHERE id = $1", [job.id]);
    return { id: job.id, status: 'removing' };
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
  return { ...row, account: accountName, chat_id: chatId, title: membership.title, status: 'joined',
    target_kind: row?.target_kind ?? 'chat_id', target_value: row?.target_value ?? chatId, telegram_user_id: membership.telegram_user_id };
}

async function forgetAliases(client, row) {
  const { rows } = await client.query(`SELECT id,status,approval_check_failed FROM telegram_join_targets WHERE id = $1
    OR (chat_id = $2 AND (account IS NULL OR account = $3))
    ORDER BY id FOR UPDATE`, [row.id, row.chat_id, row.account]);
  for (const alias of rows) await lock(client, ':spektr-target:' + alias.id);
  await client.query('DELETE FROM telegram_join_targets WHERE id = ANY($1::bigint[])', [rows.map(r => r.id)]);
  return rows;
}

export function requestTargetRemoval(pool, request) {
  return transaction(pool, async client => {
    // Joining by a second reference can reveal the peer only after Telegram replies.
    await lock(client, ':spektr-private-join');
    const saved = await existing(client, request.id, request.accountName, request.chatId, request);
    if (saved) return saved;
    const row = await resolveTarget(client, request);
    if (!row) return { id: request.id, status: 'removed' };
    checkSelection(row, request);
    if (row.account) await lock(client, ':spektr-account:' + row.account);
    const prior = row.chat_id && await existing(client, null, row.account, row.chat_id, request);
    const aliases = await forgetAliases(client, row);
    if (prior) return { id: request.id || prior.id, status: prior.status };
    const checkApproval = aliases.some(alias => uncertain.has(alias.status) || alias.approval_check_failed);
    const membership = row.account && row.chat_id && (await client.query(`SELECT s.telegram_user_id FROM telegram_memberships m
      JOIN telegram_membership_snapshots s USING (account) LEFT JOIN telegram_accounts a ON a.account=s.account
      WHERE m.account=$1 AND m.chat_id=$2 AND (a.account IS NULL OR a.telegram_user_id=s.telegram_user_id)`,
    [row.account, row.chat_id])).rows[0];
    const confirmed = Boolean(membership) || [row, ...aliases].some(alias => ['joined','already_member'].includes(alias.status));
    if (!row.account || !(checkApproval || confirmed || remote.has(row.status)
      || (row.status === 'failed' && row.chat_id))) {
      return { id: row.id, status: 'removed' };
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

export async function cancelRemovedAlias(client, row, chatId) {
  if (!chatId) return false;
  const { rowCount } = await client.query(`DELETE FROM telegram_join_targets t WHERE id = $1 AND EXISTS (
    SELECT 1 FROM telegram_target_removals r WHERE r.chat_id = $2 AND (t.account IS NULL OR t.account = r.account)
      AND (r.status <> 'removed' OR t.created_at <= r.requested_at))`, [row.id, chatId]);
  return rowCount > 0;
}

// An opaque invitation can identify the peer only after Telegram accepted a join.
// Keep the account lock while turning that late result into a durable departure.
export async function reconcileRemovedJoin(client, id, chatId, status, submitted) {
  const { rows: [stale] } = await client.query(`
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
    const row = { ...stale, chat_id: chatId, status: 'removed' };
    if (stale.wanted) return row;
    // An old queue entry must never cause another session to leave a chat it already owned.
    const requestedHere = submitted || stale.status === 'awaiting_approval';
    if (!stale.same_account && (!requestedHere || stale.member_before)) return row;
    const { rows: [active] } = await client.query(`SELECT id,status,failure_reason FROM telegram_target_removals
      WHERE account=$1 AND telegram_user_id=$2 AND chat_id=$3 AND status <> 'removed' LIMIT 1`,
    [stale.account, stale.telegram_user_id, chatId]);
    if (active) return { ...row, ...active };
    await client.query(`INSERT INTO telegram_target_removals
      (id, account, telegram_user_id, chat_id, target_kind, target_value, title, check_approval, requested_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [id, stale.account, stale.telegram_user_id, chatId,
      stale.target_kind, stale.target_value, stale.title, status === 'awaiting_approval', stale.withdrawal]);
    return { ...row, status: 'removing' };
  });
}

async function complete(client, job, chatId) {
  await lockMembershipPublication(client, job.account);
  await client.query(`UPDATE telegram_target_removals SET status = 'removed', finished_at = clock_timestamp(),
    chat_id = $2 WHERE id = $1`, [job.id, chatId]);
  await client.query(`DELETE FROM telegram_memberships m USING telegram_membership_snapshots s
    WHERE m.account = $1 AND m.chat_id = $2 AND s.account = m.account AND s.telegram_user_id = $3`,
  [job.account, chatId, job.telegram_user_id]);
}

async function runJob(client, account, job) {
  let chatId = job.chat_id;
  if (!chatId) {
    // Private invite hashes identify a specific invite. A public name alone may have moved.
    if (job.target_kind !== 'invite_hash') return 'blocked';
    const resolved = await account.inspect({ kind: job.target_kind, value: job.target_value, chatId: '' });
    if (resolved.status !== 'joined') return 'waiting';
    chatId = resolved.chatId;
    if (!chatId) return 'waiting';
    await client.query('UPDATE telegram_target_removals SET chat_id = $2 WHERE id = $1', [job.id, chatId]);
  }
  const result = await account.leaveGroup(chatId, job.check_approval ? async () => {
    await client.query('UPDATE telegram_target_removals SET check_approval = false WHERE id = $1', [job.id]);
    job.check_approval = false;
  } : undefined);
  if (result === 'blocked' || result === 'owner') return result;
  if (result === 'absent' && job.check_approval) return 'waiting';
  if (result !== 'left' && result !== 'absent') throw failure('UNAVAILABLE');
  await transactionOnClient(client, () => complete(client, job, chatId));
  return 'removed';
}

async function transactionOnClient(client, action) {
  await client.query('BEGIN');
  try {
    const result = await action();
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

export async function processTargetRemoval(pool, monitor) {
  const online = monitor.connectedSessions();
  if (!online.length) return false;
  const { rows: [candidate] } = await pool.query(`SELECT r.id,r.account FROM telegram_target_removals r
    JOIN unnest($1::text[], $2::bigint[]) sessions(name,uid) ON r.account=sessions.name
    LEFT JOIN telegram_accounts a ON a.account=r.account
    WHERE r.status='removing' AND r.next_attempt_at <= now()
      AND (r.telegram_user_id<>sessions.uid OR a.join_blocked_until IS NULL OR a.join_blocked_until <= now())
    ORDER BY r.next_attempt_at,r.id LIMIT 1`, [online.map(s => s.accountName), online.map(s => s.userId)]);
  if (!candidate) return false;
  const client = await pool.connect();
  const key = ':spektr-account:' + candidate.account;
  let acquired = false;
  let discard = false;
  try {
    const locked = await client.query(`SELECT pg_try_advisory_lock(${keyHash}) AS acquired`, [key]);
    if (!(acquired = locked.rows[0].acquired)) return false;
    const { rows: [job] } = await client.query(`SELECT r.* FROM telegram_target_removals r WHERE r.id = $1
      AND r.status='removing' AND r.next_attempt_at <= now() AND NOT EXISTS (
        SELECT 1 FROM telegram_accounts a WHERE a.account=r.account AND a.telegram_user_id=r.telegram_user_id
        AND a.join_blocked_until > now())`, [candidate.id]);
    if (!job) return false;
    let result;
    let reason;
    let delay = approvalPollSeconds;
    try {
      const account = monitor.targetAccount(job.account);
      if (account.userId !== job.telegram_user_id) reason = 'identity_conflict';
      else result = await runJob(client, account, job);
    } catch (error) {
      if (error.retryable === false) {
        result = 'blocked';
        reason = error.code === 'PERMISSION_DENIED' ? 'restricted' : 'failed';
      }
      else if (!error.retryable && !['UNAVAILABLE','DEADLINE_EXCEEDED','ABORTED','CANCELLED'].includes(error.code)) throw error;
      delay = error.retryAfterSeconds || retrySeconds;
      if (error.code === 'RESOURCE_EXHAUSTED') {
        await client.query(`UPDATE telegram_accounts SET join_blocked_until = greatest(join_blocked_until, now() + $2 * interval '1 second')
          WHERE account = $1`, [job.account, delay]);
      }
    }
    if (result !== 'removed') {
      if (result === 'owner' || result === 'blocked') reason ??= result === 'owner' ? 'owner' : 'restricted';
      await client.query(`UPDATE telegram_target_removals SET status = $2, failure_reason = $4,
        next_attempt_at = now() + $3 * interval '1 second' WHERE id = $1`,
      [job.id, reason ? 'remove_failed' : 'removing', delay, reason ?? null]);
    }
    return true;
  } finally {
    if (acquired) {
      try { await client.query(`SELECT pg_advisory_unlock(${keyHash})`, [key]); }
      catch { discard = true; }
    }
    client.release(discard);
  }
}
