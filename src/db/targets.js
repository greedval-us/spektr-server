import { validateAccountName } from '../config/index.js';
import { clearance, recordJoinError, reserveNextTarget } from './join-queue.js';
import { checkApproval, saveJoinResult } from './join-results.js';
import { transaction } from './pool.js';
import { coverTarget, reopenDepartedTarget, releaseDepartedAlias } from './target-coverage.js';
import { mayInspect, noteInspectionLimit, offlineCoverageUnknown } from './coverage-checks.js';
import { discoverInviteOwner } from '../telegram/invite-coverage.js';
import { formatInviteLink, parseTargetReference } from '../telegram/target-reference.js';
import { cancelRemovedAlias, processTargetRemoval, requestTargetRemoval } from './target-removals.js';

const operationCodes = new Set([
  'ABORTED', 'ALREADY_EXISTS', 'CANCELLED', 'DEADLINE_EXCEEDED', 'FAILED_PRECONDITION',
  'INVALID_ARGUMENT', 'NOT_FOUND', 'PERMISSION_DENIED', 'RESOURCE_EXHAUSTED', 'UNAVAILABLE',
]);

function failure(code) {
  return Object.assign(new Error(code), { code });
}

export { parseTargetReference };

function positiveId(id) {
  if (typeof id !== 'string' || !/^[1-9]\d{0,18}$/.test(id) || BigInt(id) > 9223372036854775807n) {
    throw failure('INVALID_ARGUMENT');
  }
  return id;
}

function requireChatId(chatId) {
  if (typeof chatId !== 'string' || !/^-[1-9]\d{0,18}$/.test(chatId) || BigInt(chatId) < -9223372036854775808n) {
    throw failure('INVALID_ARGUMENT');
  }
}

function requireAccountName(accountName) {
  try {
    validateAccountName(accountName);
  } catch {
    throw failure('INVALID_ARGUMENT');
  }
}

function target(row) {
  const reference = row.target_kind === 'username' ? '@' + row.target_value : formatInviteLink(row.target_value);
  return {
    id: row.id,
    reference: row.target_kind === 'chat_id' ? row.title || row.chat_id : reference,
    accountName: row.account ?? '',
    status: row.status,
    chatId: row.chat_id ?? '',
    ...retryDetails(row),
  };
}

function retryDetails(row) {
  if (row.status === 'awaiting_approval') {
    const check = { nextCheckAt: row.next_join_at.toISOString() };
    if (row.join_failures) Object.assign(check, { attemptCount: row.join_failures, failureReason: row.failure_reason || 'temporary' });
    return check;
  }
  if (row.status === 'remove_failed') return { failureReason: row.failure_reason || 'failed' };
  if (row.status === 'failed') return { attemptCount: row.join_failures, failureReason: row.failure_reason || 'failed' };
  if (!row.join_failures || !['pending', 'assigned', 'joining'].includes(row.status)) return {};
  return { attemptCount: row.join_failures, failureReason: row.failure_reason || 'temporary',
    nextAttemptAt: row.next_join_at.toISOString() };
}

// Both the identity check and assignment share the account row lock with cleanup.
async function claim(client, id, accountName, userId, { previousAccount, readOnly, inspecting = false }) {
  await client.query('BEGIN');
  try {
    await client.query(`
      INSERT INTO telegram_accounts (account, telegram_user_id, accepts_joins) VALUES ($1, $2, true)
      ON CONFLICT DO NOTHING`, [accountName, userId]);
    const account = await client.query(`
      SELECT telegram_user_id, accepts_joins, join_blocked_until > now() AS blocked
      FROM telegram_accounts WHERE account = $1 FOR UPDATE`, [accountName]);
    if (account.rows[0]?.telegram_user_id !== userId) throw failure('FAILED_PRECONDITION');
    if (!readOnly && !account.rows[0].accepts_joins) throw failure('FAILED_PRECONDITION');
    if (account.rows[0].blocked) throw failure('RESOURCE_EXHAUSTED');
    const allowed = await client.query(`SELECT 1 FROM telegram_accounts a WHERE a.account = $1 AND ${clearance}`, [accountName]);
    if (!allowed.rowCount) throw failure('FAILED_PRECONDITION');
    const selected = await client.query('SELECT * FROM telegram_join_targets WHERE id = $1 FOR UPDATE', [id]);
    const row = selected.rows[0];
    if (!row) throw failure('NOT_FOUND');
    const canMove = row.status === 'assigned' && row.account === previousAccount;
    if (row.status !== 'already_member' && row.account && row.account !== accountName && !canMove) throw failure('FAILED_PRECONDITION');
    if (!inspecting && !readOnly && ['pending', 'assigned'].includes(row.status)) {
      await client.query(`UPDATE telegram_join_targets SET account = $2, status = 'joining',
        assigned_from_queue_at = CASE WHEN account IS NULL THEN clock_timestamp() END WHERE id = $1`, [id, accountName]);
      row.account = accountName;
      row.status = 'joining';
    }
    await client.query('COMMIT');
    return row;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

async function saveResult(client, id, status, chatId, submitted = false) {
  return target(await saveJoinResult(client, id, status, chatId, submitted));
}

async function joinClaimed(client, row, account, inspected) {
  if (['failed', 'joined', 'already_member', 'left', 'needs_invite'].includes(row.status)) return target(row);
  const reference = { kind: row.target_kind, value: row.target_value, chatId: row.chat_id ?? '' };
  try {
    if (row.status === 'awaiting_approval') return target(await checkApproval(client, row, account));
    const current = inspected ?? await account.inspect(reference);
    if (row.chat_id && current.chatId && current.chatId !== row.chat_id) throw failure('FAILED_PRECONDITION');
    if (current.status === 'joined') return await saveResult(client, row.id, 'joined', current.chatId);
    // Reserve a known chat ID before sending anything, also across alternative references.
    await saveResult(client, row.id, 'joining', current.chatId);
    const result = await account.join({ ...reference, chatId: current.chatId || reference.chatId });
    return await saveResult(client, row.id, result.status, result.chatId, result.alreadyMember !== true);
  } catch (error) {
    // SQL and transport failures are separate: a DB outage must not turn an
    // ambiguous Telegram outcome into a definitive denial.
    if (operationCodes.has(error.code)) {
      await recordJoinError(client, row, error);
    }
    throw error;
  }
}

export function createTargetService({ pool, monitor, isReadyForAssignment = () => true, listSavedSessions, refreshSessionMemberships }) {
  async function sessionNamesFor(online) {
    if (!listSavedSessions) return null;
    return [...new Set([...await listSavedSessions(), ...online.map(session => session.accountName)])];
  }

  async function listPage({ beforeId, limit }, filter = '', parameters = []) {
    const cursor = beforeId === undefined || beforeId === '' ? null : positiveId(beforeId);
    const size = limit === undefined || limit === 0 ? 50 : limit;
    if (!Number.isInteger(size) || size < 1 || size > 100) throw failure('INVALID_ARGUMENT');
    const columns = 'id,target_kind,target_value,chat_id,title,status,account,failure_reason';
    const removals = filter ? '' : `UNION ALL SELECT ${columns}, 0, NULL::timestamptz FROM telegram_target_removals
      WHERE status <> 'removed' AND ($1::bigint IS NULL OR id < $1)`;
    const result = await pool.query(`
      SELECT ${columns}, join_failures,next_join_at FROM telegram_join_targets WHERE ($1::bigint IS NULL OR id < $1)
        AND (status <> 'left' OR account IS NOT NULL) ${filter} ${removals}
      ORDER BY id DESC LIMIT $2`, [cursor, size + 1, ...parameters]);
    const targets = result.rows.slice(0, size).map(target);
    return { targets, nextBeforeId: result.rowCount > size ? targets.at(-1).id : '' };
  }

  async function checkAndJoin(client, id, accountName, account, options) {
    const { readOnly } = options;
    const row = await claim(client, id, accountName, account.userId, { ...options, inspecting: true });
    if (row.status === 'awaiting_approval') {
      if (row.chat_id) refreshSessionMemberships?.({ accountName, userId: account.userId });
      return joinClaimed(client, row, account);
    }
    if (await cancelRemovedAlias(client, row, row.chat_id)) return target({ ...row, status: 'removed' });
    if (!['pending', 'assigned', 'joining'].includes(row.status)) return await joinClaimed(client, row, account);
    const candidate = { accountName, userId: account.userId };
    const online = () => monitor.connectedSessions?.() ?? [candidate];
    const sessions = online();
    if (!isReadyForAssignment(sessions)) return target(row);
    const sessionNames = await sessionNamesFor(sessions);
    const cached = await coverTarget(client, row, { sessionNames });
    if (cached) return target(await cancelRemovedAlias(client, cached, cached.chat_id) ? { ...cached, status: 'removed' } : cached);
    const reference = { kind: row.target_kind, value: row.target_value, chatId: row.chat_id ?? '' };
    // A private invitation may reveal no peer ID until a member inspects it.
    // Hold this lock through the actual join so two aliases cannot both pass the check.
    await options.lock(':spektr-private-join', reference.kind !== 'invite_hash');
    let current;
    try {
      current = await account.inspect(reference);
      if (reference.chatId && current.chatId && reference.chatId !== current.chatId) throw failure('FAILED_PRECONDITION');
    } catch (error) {
      if (operationCodes.has(error.code)) await recordJoinError(client, row, error, accountName, readOnly);
      throw error;
    }
    if (row.status === 'joining' && current.status === 'joined') return await saveResult(client, id, 'joined', current.chatId);
    let chatId = current.chatId || reference.chatId;
    let owner = current.status === 'joined' ? candidate : null;
    if (reference.kind === 'invite_hash' && !chatId) {
      async function lockOwner(session) {
        await options.lock(':spektr-account:' + session.accountName);
        if (monitor.targetAccount(session.accountName).userId !== session.userId) throw failure('ABORTED');
      }
      try {
        ({ chatId, owner } = await discoverInviteOwner({
          reference, candidateName: accountName, monitor, sessions,
          canInspect: session => mayInspect(client, session),
          onRateLimit: async (session, error) => {
            await lockOwner(session);
            await noteInspectionLimit(client, session, error);
          },
        }));
      } catch (error) {
        if (error.code === 'UNAVAILABLE') await recordJoinError(client, row, error, accountName, readOnly);
        throw error;
      }
      if (owner) await lockOwner(owner);
    }
    if (await cancelRemovedAlias(client, row, chatId)) return target({ ...row, status: 'removed' });
    const covered = await coverTarget(client, row, { chatId, owner, sessionNames });
    if (covered) return target(covered);
    if (owner || readOnly) return target(row);
    const original = new Map(sessions.map(s => [s.accountName, s.userId]));
    const offline = (sessionNames ?? []).filter(name => !original.has(name));
    if (await offlineCoverageUnknown(client, offline, chatId)) return target(row);
    const latest = online();
    if (latest.length !== sessions.length || latest.some(s => original.get(s.accountName) !== s.userId) ||
        !isReadyForAssignment(latest)) return target(row);
    if (chatId) {
      // A late-resolved invite still has a live application if its original
      // peer reservation was removed. Do not send another request for it.
      const approval = await client.query(`SELECT 1 FROM telegram_join_targets
        WHERE chat_id=$1 AND id<>$2 AND status='awaiting_approval' LIMIT 1`, [chatId, id]);
      if (approval.rowCount) return target(row);
      await releaseDepartedAlias(client, chatId, id);
    }
    const claimed = await claim(client, id, accountName, account.userId, options);
    return await joinClaimed(client, claimed, account, { ...current, chatId });
  }

  const service = {
    async remove({ id = '', accountName = '', chatId = '', expectedAccountName, expectedChatId } = {}) {
      if (id) {
        if (accountName || chatId) throw failure('INVALID_ARGUMENT');
        if (expectedAccountName !== undefined && expectedAccountName !== '') requireAccountName(expectedAccountName);
        if (expectedChatId !== undefined && expectedChatId !== '') requireChatId(expectedChatId);
        return requestTargetRemoval(pool, { id: positiveId(id), expectedAccountName, expectedChatId });
      }
      if (expectedAccountName !== undefined || expectedChatId !== undefined) throw failure('INVALID_ARGUMENT');
      requireAccountName(accountName);
      requireChatId(chatId);
      return requestTargetRemoval(pool, { accountName, chatId });
    },
    async add({ reference, refreshMemberships = false }) {
      const { kind, value } = parseTargetReference(reference);
      return transaction(pool, async client => {
        const result = await client.query(`
          INSERT INTO telegram_join_targets (target_kind, target_value) VALUES ($1, $2)
          ON CONFLICT (target_kind, target_value) DO UPDATE SET target_value = EXCLUDED.target_value
          RETURNING *`, [kind, value]);
        let row = result.rows[0];
        const leaving = await client.query(`SELECT 1 FROM telegram_target_removals WHERE status <> 'removed'
          AND ((target_kind = $1 AND target_value = $2) OR chat_id = $3) LIMIT 1`, [kind, value, row.chat_id]);
        if (leaving.rowCount) throw failure('FAILED_PRECONDITION');
        const online = monitor?.connectedSessions?.() ?? [];
        const ready = isReadyForAssignment(online, refreshMemberships);
        if (['joined', 'already_member', 'left'].includes(row.status)) {
          if (row.status !== 'left' && !ready && online.some(session => session.accountName === row.account)) {
            await client.query('UPDATE telegram_join_targets SET recheck_membership = true WHERE id = $1', [row.id]);
            return target(row);
          }
          row = await reopenDepartedTarget(client, row);
        }
        if (ready && row.status === 'pending') {
          const sessionNames = await sessionNamesFor(online);
          const covered = await coverTarget(client, row, { sessionNames });
          if (covered && await cancelRemovedAlias(client, covered, covered.chat_id)) throw failure('FAILED_PRECONDITION');
          return target(covered ?? row);
        }
        return target(row);
      });
    },

    async retry({ id } = {}) {
      positiveId(id);
      return transaction(pool, async client => {
        const { rows: [row] } = await client.query('SELECT * FROM telegram_join_targets WHERE id = $1 FOR UPDATE', [id]);
        if (!row) throw failure('NOT_FOUND');
        if (row.status !== 'failed') throw failure('FAILED_PRECONDITION');
        // A previous denial or ambiguous submission stays with its account. The worker
        // checks both membership and Telegram's account limits before trying again.
        const updated = await client.query(`UPDATE telegram_join_targets
          SET status = CASE WHEN account IS NULL THEN 'pending' WHEN approval_check_failed THEN 'awaiting_approval' ELSE 'joining' END,
            approval_check_failed = false, failure_reason = NULL, join_failures = 0, next_join_at = now()
          WHERE id = $1 RETURNING *`, [id]);
        return target(updated.rows[0]);
      });
    },

    list(request = {}) {
      return listPage(request);
    },

    async listSession({ accountName, category, beforeId, limit } = {}) {
      requireAccountName(accountName);
      if (category !== 'joined' && category !== 'waiting') throw failure('INVALID_ARGUMENT');
      const filter = category === 'joined' ? "AND account = $3 AND status IN ('joined', 'already_member')"
        : "AND account = $3 AND status IN ('pending', 'assigned', 'joining', 'awaiting_approval')";
      return listPage({ beforeId, limit }, filter, [accountName]);
    },

    async join({ id, accountName, previousAccount, readOnly = false }) {
      positiveId(id);
      requireAccountName(accountName);
      // A session lock serializes the entire join without leaving a transaction
      // open during Telegram requests. PostgreSQL releases it if the process dies.
      const lockKey = "hashtextextended(current_schema() || $1::text, 0)";
      const acquired = [];
      const client = await pool.connect();
      let discard = false;
      try {
        // The account lock also serializes Telegram limits across different targets.
        async function lock(key, shared = false) {
          const acquire = shared ? 'pg_try_advisory_lock_shared' : 'pg_try_advisory_lock';
          const result = await client.query(`SELECT ${acquire}(${lockKey}) AS locked`, [key]);
          if (!result.rows[0].locked) throw failure('ABORTED');
          acquired.push({ key, shared });
        }
        await lock(':spektr-account:' + accountName);
        await lock(':spektr-target:' + id);
        const account = monitor.targetAccount(accountName);
        return await checkAndJoin(client, id, accountName, account, { previousAccount, readOnly, lock });
      } finally {
        for (const { key, shared } of acquired.reverse()) {
          try {
            const release = shared ? 'pg_advisory_unlock_shared' : 'pg_advisory_unlock';
            await client.query(`SELECT ${release}(${lockKey})`, [key]);
          } catch {
            discard = true;
          }
        }
        client.release(discard);
      }
    },
    async processNext() {
      if (await processTargetRemoval(pool, monitor)) return true;
      const work = await reserveNextTarget(pool, () => monitor.connectedSessions(), isReadyForAssignment);
      if (!work) return false;
      try {
        await service.join(work);
      } catch (error) {
        // Classified Telegram failures have already updated the durable schedule.
        // Disconnection, contention or a new pause before claim keep the reservation.
        if (!operationCodes.has(error.code)) throw error;
      }
      return true;
    },
  };
  return service;
}
