import type { Pool } from 'pg';
import type { JoinWork, ParsedReference, TargetRow } from '../../domain/target.ts';
import type { LockedTarget, Page, Scope } from '../../ports/repository.ts';
import { missingMembership } from '../../../../db/reply-access.ts';
import { targetStatus, canRetryJoin, isCovered } from '../../../../contracts/targets.js';
import { lockKeys } from '../../../../db/lock-keys.js';
import { telegramPages } from '../../../../config/telegram.js';
import { failure } from '../../../../errors.js';
import { positiveId } from '../../../../request-validation.js';
import { clearance } from '../../../../db/join-clearance.js';
import { transaction } from '../../../../db/pool.js';
import { transactionOnClient } from '../../../../db/transaction-on-client.ts';
import { withSessionLocks, type SqlConnection as Connection, type LockedConnection } from '../../../../db/session-locks.ts';
type Locks = Pick<LockedTarget, 'lockInspection' | 'lockAccount'>;
type Claim = { previousAccount: JoinWork['previousAccount']; readOnly: boolean; inspecting: boolean };
type Account = { telegram_user_id: string; accepts_joins: boolean; blocked: boolean | null; restricted: boolean };

// Both the identity check and assignment share the account row lock with cleanup.
export async function claim(client: LockedConnection, id: string, accountName: string, userId: string,
  { previousAccount, readOnly, inspecting }: Claim) {
  return transactionOnClient(client, async () => {
    await client.query(`
      INSERT INTO telegram_accounts (account, telegram_user_id, accepts_joins) VALUES ($1, $2, true)
      ON CONFLICT DO NOTHING`, [accountName, userId]);
    const { rows: [account] } = await client.query<Account>(`
      SELECT telegram_user_id, accepts_joins, join_blocked_until > now() AS blocked,
        EXISTS (SELECT 1 FROM telegram_account_restrictions r WHERE r.telegram_user_id = a.telegram_user_id) AS restricted
      FROM telegram_accounts a WHERE account = $1 FOR UPDATE`, [accountName]);
    if (account?.telegram_user_id !== userId) throw failure('FAILED_PRECONDITION');
    if (!readOnly && (!account.accepts_joins || account.restricted)) throw failure('FAILED_PRECONDITION');
    if (account.blocked) throw failure('RESOURCE_EXHAUSTED');
    const allowed = await client.query(`SELECT 1 FROM telegram_accounts a WHERE a.account = $1 AND ${clearance}`, [accountName]);
    if (!allowed.rowCount) throw failure('FAILED_PRECONDITION');
    const selected = await client.query<TargetRow>('SELECT * FROM telegram_join_targets WHERE id = $1 FOR UPDATE', [id]);
    const row = selected.rows[0];
    if (!row) throw failure('NOT_FOUND');
    const canMove = row.status === targetStatus.assigned && row.account === previousAccount;
    if (row.status !== targetStatus.alreadyMember && row.account && row.account !== accountName && !canMove) throw failure('FAILED_PRECONDITION');
    if (!inspecting && !readOnly && (row.status === targetStatus.pending || row.status === targetStatus.assigned)) {
      await client.query(`UPDATE telegram_join_targets SET account = $2, status = 'joining',
        assigned_from_queue_at = CASE WHEN account IS NULL OR assigned_from_queue_at IS NOT NULL THEN clock_timestamp() END
        WHERE id = $1`, [id, accountName]);
      row.account = accountName;
      row.status = targetStatus.joining;
    }
    return row;
  });
}

export async function readTargetPage(pool: Pool, request: Page, scope?: Scope) {
  const { accountName, category } = scope ?? {};
  const { beforeId, limit } = request;
  const cursor = beforeId === undefined || beforeId === '' ? null : positiveId(beforeId);
  const size = limit === undefined || limit === 0 ? telegramPages.defaultSize : limit;
  if (!Number.isInteger(size) || size < 1 || size > telegramPages.maxSize) throw failure('INVALID_ARGUMENT');
  let filter = '';
  // Keep literal predicates for the partial indexes. The database tests
  // check these lists against the isCovered and isScheduled contracts.
  if (category === 'joined') filter = "AND account = $3 AND status IN ('joined', 'already_member')";
  if (category === 'waiting') filter = "AND account = $3 AND status IN ('pending', 'assigned', 'joining', 'awaiting_approval')";
  const columns = 'id,target_kind,target_value,chat_id,title,status,account,failure_reason';
  const removals = filter ? '' : `UNION ALL SELECT ${columns}, 0, NULL::timestamptz FROM telegram_target_removals
    WHERE status <> 'removed' AND ($1::bigint IS NULL OR id < $1)`;
  const source = `
    SELECT id,target_kind,target_value,chat_id,title,
      CASE WHEN ${missingMembership} THEN 'membership_missing' ELSE status END AS status,
      account,failure_reason,join_failures,next_join_at FROM telegram_join_targets t WHERE ($1::bigint IS NULL OR id < $1)
      AND (status <> 'left' OR account IS NOT NULL) ${filter} ${removals}`;
  const values = scope ? [cursor, size + 1, accountName] : [cursor, size + 1];
  const conditions = [];
  if (!scope && request.status) conditions.push('status = $' + values.push(request.status));
  if (!scope && request.search) {
    const term = '$' + values.push(request.search);
    conditions.push(`strpos(lower(concat_ws(chr(10), title, account, chat_id::text, target_value,
      CASE target_kind WHEN 'username' THEN '@' || target_value
        WHEN 'invite_hash' THEN 'https://t.me/+' || target_value END,
      CASE target_kind WHEN 'username' THEN 'https://t.me/' || target_value
        WHEN 'invite_hash' THEN 'https://t.me/joinchat/' || target_value END)), lower(${term})) > 0`);
  }
  const query = conditions.length ? `SELECT * FROM (${source}) AS queue WHERE ${conditions.join(' AND ')}` : source;
  const result = await pool.query<TargetRow>(query + ' ORDER BY id DESC LIMIT $2', values);
  const rows = result.rows.slice(0, size);
  return { rows, nextBeforeId: result.rows.length > size ? rows.at(-1)?.id ?? '' : '' };
}

export async function hasOtherApproval(client: Connection, chatId: string, id: string) {
  const result = await client.query(`SELECT 1 FROM telegram_join_targets
    WHERE chat_id=$1 AND id<>$2 AND status='awaiting_approval' LIMIT 1`, [chatId, id]);
  return result.rows.length > 0;
}

export async function requestMembershipRecheck(client: Connection, id: string) {
  await client.query('UPDATE telegram_join_targets SET recheck_membership = true WHERE id = $1', [id]);
}

export async function withImportedTarget<T>(pool: Pool, { kind, value }: ParsedReference,
  update: (client: Connection, row: TargetRow) => Promise<T>) {
  return transaction(pool, async client => {
    const result = await client.query<TargetRow>(`
      INSERT INTO telegram_join_targets (target_kind, target_value) VALUES ($1, $2)
      ON CONFLICT (target_kind, target_value) DO UPDATE SET target_value = EXCLUDED.target_value
      RETURNING *, (xmax <> 0) AS existing`, [kind, value]);
    const row = result.rows[0];
    if (!row) throw failure('INTERNAL');
    const leaving = await client.query(`SELECT 1 FROM telegram_target_removals WHERE status <> 'removed'
      AND ((target_kind = $1 AND target_value = $2) OR chat_id = $3) LIMIT 1`, [kind, value, row.chat_id]);
    if (leaving.rowCount) throw failure('FAILED_PRECONDITION');
    return update(client, row);
  });
}

export function retryFailedTarget(pool: Pool, id: string) {
  return transaction(pool, async client => {
    const { rows: [row] } = await client.query<TargetRow>('SELECT * FROM telegram_join_targets WHERE id = $1 FOR UPDATE', [id]);
    if (!row) throw failure('NOT_FOUND');
    if (isCovered(row.status)) {
      // Retain the peer ID. A public handle can move between the last scan and a manual retry.
      const { rows: [reopened] } = await client.query<TargetRow>(`UPDATE telegram_join_targets t
        SET status=CASE WHEN target_kind='chat_id' THEN 'needs_invite' ELSE 'pending' END,
          account=NULL, membership_observed_at=NULL, next_join_at=now(), join_failures=0,
          failure_reason=NULL, recheck_membership=false, approval_requested_at=NULL, approval_alias=false
        WHERE t.id=$1 AND ${missingMembership} RETURNING t.*`, [id]);
      if (!reopened) throw failure('FAILED_PRECONDITION');
      return reopened;
    }
    if (!canRetryJoin(row.status)) throw failure('FAILED_PRECONDITION');
    // A previous denial or ambiguous submission stays with its account. The worker
    // checks both membership and Telegram's account limits before trying again.
    const updated = await client.query<TargetRow>(`UPDATE telegram_join_targets
      SET status = CASE WHEN account IS NULL THEN 'pending' WHEN approval_check_failed THEN 'awaiting_approval' ELSE 'joining' END,
        approval_check_failed = false, failure_reason = NULL, join_failures = 0, next_join_at = now()
      WHERE id = $1 RETURNING *`, [id]);
    if (!updated.rows[0]) throw failure('INTERNAL');
    return updated.rows[0];
  });
}

export function withTargetLocks<T>(pool: Pool, accountName: string, id: string,
  run: (client: LockedConnection, locks: Locks) => Promise<T>): Promise<T> {
  return withSessionLocks(pool, async (client: LockedConnection, lock: (key: string, shared?: boolean) => Promise<void>) => {
    const lockAccount = (name: string) => lock(lockKeys.account(name));
    await lockAccount(accountName);
    await lock(lockKeys.target(id));
    return run(client, {
      lockAccount,
      lockInspection: kind => lock(lockKeys.privateJoin, kind !== 'invite_hash'),
    });
  });
}
