import { transaction } from './pool.js';
import { coverTarget, reopenDepartedTarget } from './target-coverage.js';

const covered = new Set(['joined', 'already_member']);
const scheduled = new Set(['pending', 'assigned', 'joining', 'awaiting_approval']);

function failure(code) {
  return Object.assign(new Error(code), { code });
}

async function prepareRemoval(client, accountName) {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':spektr-distribution', 0))");
  const lock = await client.query(`SELECT pg_try_advisory_xact_lock(
    hashtextextended(current_schema() || ':spektr-account:' || $1::text, 0)) AS acquired`, [accountName]);
  if (!lock.rows[0].acquired) throw failure('ABORTED');
  const cleanup = await client.query(`SELECT 1 FROM telegram_cleanup_runs
    WHERE account = $1 AND status IN ('queued', 'running')`, [accountName]);
  if (cleanup.rowCount) throw failure('FAILED_PRECONDITION');
}

async function recordCoverage(client, row, chatId, sessionNames) {
  const observed = await coverTarget(client, row, { chatId, sessionNames });
  if (observed) return 'coveredCount';
  return row.status === 'needs_invite' ? 'needsInviteCount' : 'queuedCount';
}

async function transferChat(client, chat, sessionNames) {
  const { chat_id: chatId, title, username } = chat;
  const known = await client.query(`SELECT * FROM telegram_join_targets
    WHERE chat_id = $1 OR (target_kind = 'username' AND target_value = $2)
    ORDER BY id FOR UPDATE`, [chatId, username]);
  // A worker may have released its row lock to talk to Telegram. It retains this
  // advisory lock through the write of the result, including on another account.
  const busy = await client.query(`SELECT 1 FROM unnest($1::bigint[]) ids(id)
    WHERE NOT pg_try_advisory_xact_lock(hashtextextended(current_schema() || ':spektr-target:' || id::text, 0))
    LIMIT 1`, [known.rows.map(row => row.id)]);
  if (busy.rowCount) throw failure('ABORTED');

  const candidates = [];
  let linklessOwner;
  const publicNameTaken = known.rows.some(row => row.target_kind === 'username' && row.target_value === username &&
    row.chat_id && row.chat_id !== chatId);
  for (let row of known.rows) {
    if (row.chat_id && row.chat_id !== chatId) continue;
    const knewChat = Boolean(row.chat_id);
    if (covered.has(row.status)) {
      if (sessionNames === null || sessionNames.includes(row.account)) {
        row = await reopenDepartedTarget(client, row);
        if (covered.has(row.status)) {
          if (row.target_kind !== 'chat_id') return 'coveredCount';
          linklessOwner = row;
        }
      }
    }
    if (row.status === 'failed' || (sessionNames && row.account && !sessionNames.includes(row.account)) ||
        (knewChat && !row.chat_id)) {
      // Preserve references from obsolete registrations and completed attempts without reserving the peer.
      row = (await client.query(`UPDATE telegram_join_targets SET account = NULL, status = 'left', chat_id = $2,
        recheck_membership = false WHERE id = $1 RETURNING *`, [row.id, chatId])).rows[0];
    }
    candidates.push(row);
  }

  // Prefer an outstanding reservation, then the snapshot's current username or
  // a previously verified invitation. A username can move to a different chat.
  let row = candidates.find(candidate => candidate.chat_id === chatId && scheduled.has(candidate.status));
  row ??= candidates.find(candidate => candidate.target_kind === 'username' && candidate.target_value === username);
  if (!row && username && !publicNameTaken) {
    row = (await client.query(`INSERT INTO telegram_join_targets (target_kind, target_value)
      VALUES ('username', $1) ON CONFLICT (target_kind, target_value) DO UPDATE
      SET target_value = EXCLUDED.target_value RETURNING *`, [username])).rows[0];
    if (row.chat_id && row.chat_id !== chatId) row = null;
  }
  row ??= candidates.find(candidate => candidate.target_kind === 'invite_hash');
  row ??= candidates.find(candidate => candidate.target_kind === 'username' && !chat.fromSnapshot);
  row ??= candidates.find(candidate => candidate.target_kind === 'chat_id');
  if (!row) {
    row = (await client.query(`INSERT INTO telegram_join_targets (target_kind, target_value, chat_id, title, status)
      VALUES ('chat_id', $1::bigint::text, $1, $2, 'needs_invite') RETURNING *`, [chatId, title])).rows[0];
  }
  if (linklessOwner) {
    if (row.target_kind !== 'chat_id') {
      await client.query(`UPDATE telegram_join_targets SET account = $2, status = 'already_member', chat_id = $3,
        membership_observed_at = $4, recheck_membership = false, join_failures = 0 WHERE id = $1`,
      [row.id, linklessOwner.account, chatId, linklessOwner.membership_observed_at ?? linklessOwner.created_at]);
    }
    return 'coveredCount';
  }
  if (row.target_kind === 'chat_id' || !scheduled.has(row.status)) {
    const status = row.target_kind === 'chat_id' ? 'needs_invite' : 'pending';
    row = (await client.query(`UPDATE telegram_join_targets SET account = NULL, status = $2, chat_id = $3,
      title = $4, membership_observed_at = NULL, recheck_membership = false, next_join_at = now(), join_failures = 0
      WHERE id = $1 RETURNING *`, [row.id, status, chatId, title])).rows[0];
  } else if (!row.chat_id) {
    row = (await client.query('UPDATE telegram_join_targets SET chat_id = $2 WHERE id = $1 RETURNING *',
      [row.id, chatId])).rows[0];
  }
  return recordCoverage(client, row, chatId, sessionNames);
}

export function removeSessionData(pool, accountName, remainingSessionNames = null) {
  const sessionNames = remainingSessionNames?.filter(name => name !== accountName) ?? null;
  return transaction(pool, async client => {
    await prepareRemoval(client, accountName);
    // A requested departure must never become a join on another account.
    // Retain an unfinished exit for this identity if its key is later restored.
    await client.query(`DELETE FROM telegram_memberships m USING telegram_target_removals r, telegram_membership_snapshots s
      WHERE m.account=$1 AND s.account=m.account AND r.account=s.account AND r.telegram_user_id=s.telegram_user_id
        AND r.chat_id=m.chat_id AND r.status <> 'removed'`, [accountName]);
    await client.query(`UPDATE telegram_target_removals SET status='remove_failed', failure_reason='identity_conflict'
      WHERE account=$1 AND status <> 'removed'`, [accountName]);
    const { rows: memberships } = await client.query(`SELECT m.chat_id, m.title, lower(m.username COLLATE "C") AS username
      FROM telegram_memberships m JOIN telegram_membership_snapshots s USING (account)
      LEFT JOIN telegram_accounts a ON a.account = s.account
      WHERE m.account = $1 AND (a.account IS NULL OR a.telegram_user_id = s.telegram_user_id)
      ORDER BY m.chat_id`, [accountName]);
    const { rows: owned } = await client.query(`SELECT t.*, coalesce(
        s.scan_started_at > coalesce(t.membership_observed_at, t.created_at)
        AND (s.telegram_user_id <> a.telegram_user_id OR NOT EXISTS (
          SELECT 1 FROM telegram_memberships m WHERE m.account = t.account AND m.chat_id = t.chat_id)), false) AS departed
      FROM telegram_join_targets t JOIN telegram_accounts a USING (account)
      LEFT JOIN telegram_membership_snapshots s USING (account)
      WHERE t.account = $1 ORDER BY t.id FOR UPDATE OF t`, [accountName]);
    const chats = new Map();
    for (const target of owned) {
      if (target.chat_id && (scheduled.has(target.status) || (covered.has(target.status) && !target.departed))) {
        chats.set(target.chat_id, { chat_id: target.chat_id, title: target.title, username: null });
      }
    }
    for (const membership of memberships) {
      const username = /^[a-z][a-z0-9_]{0,31}$/.test(membership.username) ? membership.username : null;
      chats.set(membership.chat_id, { ...membership, username, fromSnapshot: true });
    }

    await client.query(`UPDATE telegram_join_targets SET status = 'left', account = NULL,
      recheck_membership = false WHERE account = $1 AND chat_id IS NOT NULL`, [accountName]);
    await client.query("UPDATE telegram_join_targets SET account = NULL WHERE account = $1 AND status = 'failed'", [accountName]);
    const detached = await client.query(`UPDATE telegram_join_targets SET status = 'pending', account = NULL,
      next_join_at = now(), join_failures = 0, membership_observed_at = NULL, recheck_membership = false
      WHERE account = $1 RETURNING *`, [accountName]);
    await client.query('DELETE FROM telegram_membership_snapshots WHERE account = $1', [accountName]);
    await client.query('DELETE FROM telegram_cleanup_runs WHERE account = $1', [accountName]);
    await client.query('DELETE FROM telegram_accounts WHERE account = $1', [accountName]);

    const counts = { queuedCount: 0, coveredCount: 0, needsInviteCount: 0 };
    for (const chat of chats.values()) counts[await transferChat(client, chat, sessionNames)]++;
    // A previously unresolved @username may already have been matched to its
    // chat above. Count and reconcile only the remaining independent references.
    const unresolved = await client.query('SELECT * FROM telegram_join_targets WHERE id = ANY($1::bigint[]) AND chat_id IS NULL',
      [detached.rows.map(row => row.id)]);
    for (const row of unresolved.rows) counts[await recordCoverage(client, row, '', sessionNames)]++;
    return counts;
  });
}
