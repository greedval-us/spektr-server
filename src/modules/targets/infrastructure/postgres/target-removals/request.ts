import type { Pool, PoolClient } from 'pg';
import type { TargetRow } from '../../../domain/target.ts';
import { planDeparture } from '../../../domain/removal-policy.ts';
import type { Removal, RemovalResult } from '../../../ports/repository.ts';
import { targetStatus } from '../../../../../contracts/targets.js';
import { lockKeys, lockSql } from '../../../../../db/lock-keys.js';
import { lockMembershipPublication } from '../../../../../db/membership-lock.ts';
import { failure } from '../../../../../errors.js';
import { transaction } from '../../../../../db/pool.js';

type Identity = { telegram_user_id: string };
type Membership = Extract<Removal, { accountName: string }>;
type Selection = Pick<TargetRow, 'account' | 'chat_id'> & Partial<Identity>;
type Subject = Selection & Pick<TargetRow, 'status' | 'target_kind' | 'target_value' | 'title'> & { id?: string };
type Lookup = { id?: string; accountName?: string | null; chatId?: string };
type Alias = Pick<TargetRow, 'id' | 'status'> & { approval_check_failed: boolean };

async function lock(client: PoolClient, key: string) {
  const result = await client.query<{ acquired: boolean }>(`SELECT pg_try_advisory_xact_lock(${lockSql.key}) AS acquired`, [key]);
  if (!result.rows[0]?.acquired) throw failure('ABORTED');
}

async function lockMembershipIdentity(client: PoolClient, { accountName, expectedUserId }: Membership) {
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

function checkSelection(row: Selection, request: Removal) {
  if ('expectedUserId' in request) {
    if (request.expectedUserId !== row.telegram_user_id) throw failure('ABORTED');
    return;
  }
  const { expectedAccountName, expectedChatId } = request;
  if ((expectedAccountName !== undefined && expectedAccountName !== (row.account ?? '')) ||
      (expectedChatId !== undefined && expectedChatId !== (row.chat_id ?? ''))) throw failure('ABORTED');
}

async function existing(client: PoolClient, request: Removal, lookup: Lookup = request) {
  const { rows: [job] } = await client.query<Selection & RemovalResult>(`
    SELECT id,status,account,chat_id,telegram_user_id FROM telegram_target_removals
    WHERE id = $1 OR (account = $2 AND chat_id = $3 AND status <> 'removed')
    ORDER BY id DESC LIMIT 1 FOR UPDATE`, [lookup.id, lookup.accountName, lookup.chatId]);
  if (!job) return;
  checkSelection(job, request);
  if (job.status === targetStatus.removeFailed) {
    await client.query("UPDATE telegram_target_removals SET status = 'removing', failure_reason=NULL, next_attempt_at = now() WHERE id = $1", [job.id]);
    return { id: job.id, status: targetStatus.removing };
  }
  return { id: job.id, status: job.status };
}

async function resolveTarget(client: PoolClient, request: Removal): Promise<Subject | undefined> {
  if ('id' in request) {
    const { rows: [row] } = await client.query<TargetRow>('SELECT * FROM telegram_join_targets WHERE id = $1 FOR UPDATE', [request.id]);
    return row;
  }
  const { accountName, chatId } = request;
  const { rows: [membership] } = await client.query<Identity & { username: string; title: string }>(`
    SELECT m.username, m.title, s.telegram_user_id FROM telegram_memberships m
    JOIN telegram_membership_snapshots s USING (account) WHERE m.account = $1 AND m.chat_id = $2`, [accountName, chatId]);
  if (!membership) throw failure('NOT_FOUND');
  const { rows: [row] } = await client.query<TargetRow>(`SELECT * FROM telegram_join_targets WHERE account = $1 AND
    (chat_id = $2 OR (chat_id IS NULL AND target_kind = 'username' AND target_value = lower($3 COLLATE "C")))
    ORDER BY (chat_id IS NOT NULL) DESC,id LIMIT 1 FOR UPDATE`, [accountName, chatId, membership.username]);
  return { ...row, account: accountName, chat_id: chatId, title: membership.title, status: targetStatus.joined,
    target_kind: row?.target_kind ?? 'chat_id', target_value: row?.target_value ?? chatId, telegram_user_id: membership.telegram_user_id };
}

async function forgetAliases(client: PoolClient, row: Subject) {
  const { rows } = await client.query<Alias>(`SELECT id,status,approval_check_failed FROM telegram_join_targets WHERE id = $1
    OR (chat_id = $2 AND (account IS NULL OR account = $3))
    ORDER BY id FOR UPDATE`, [row.id, row.chat_id, row.account]);
  for (const alias of rows) await lock(client, lockKeys.target(alias.id));
  await client.query('DELETE FROM telegram_join_targets WHERE id = ANY($1::bigint[])', [rows.map(r => r.id)]);
  return rows;
}

async function currentMembership(client: PoolClient, row: Subject) {
  if (!row.account || !row.chat_id) return;
  const { rows: [membership] } = await client.query<Identity>(`SELECT s.telegram_user_id FROM telegram_memberships m
    JOIN telegram_membership_snapshots s USING (account) LEFT JOIN telegram_accounts a ON a.account=s.account
    WHERE m.account=$1 AND m.chat_id=$2 AND (a.account IS NULL OR a.telegram_user_id=s.telegram_user_id)`,
  [row.account, row.chat_id]);
  return membership;
}

async function resolveIdentity(client: PoolClient, account: string, selected: string | undefined, membership: Identity | undefined) {
  const { rows: [identity] } = await client.query<Identity>('SELECT telegram_user_id FROM telegram_accounts WHERE account = $1', [account]);
  if (identity && selected && identity.telegram_user_id !== selected) throw failure('FAILED_PRECONDITION');
  if (identity) return identity.telegram_user_id;
  const userId = selected ?? membership?.telegram_user_id;
  if (!userId) throw failure('FAILED_PRECONDITION');
  const linked = await client.query(`INSERT INTO telegram_accounts (account,telegram_user_id,accepts_joins)
    VALUES ($1,$2,true) ON CONFLICT DO NOTHING`, [account, userId]);
  if (!linked.rowCount) throw failure('FAILED_PRECONDITION');
  return userId;
}

export function requestTargetRemoval(pool: Pool, request: Removal): Promise<RemovalResult> {
  return transaction(pool, async client => {
    // Joining by a second reference can reveal the peer only after Telegram replies.
    await lock(client, lockKeys.privateJoin);
    if ('accountName' in request) await lockMembershipIdentity(client, request);
    const saved = await existing(client, request);
    if (saved) return saved;
    const row = await resolveTarget(client, request);
    if (!row) {
      if ('id' in request) return { id: request.id, status: targetStatus.removed };
      throw failure('NOT_FOUND');
    }
    checkSelection(row, request);
    if ('id' in request && row.account) await lock(client, lockKeys.account(row.account));
    const prior = row.chat_id && await existing(client, request, { accountName: row.account, chatId: row.chat_id });
    const aliases = await forgetAliases(client, row);
    if (prior) return { id: 'id' in request ? request.id : prior.id, status: prior.status };
    const membership = await currentMembership(client, row);
    const departure = planDeparture(row, aliases, Boolean(membership));
    if (!departure) {
      if (!row.id) throw failure('INTERNAL');
      return { id: row.id, status: targetStatus.removed };
    }
    const userId = await resolveIdentity(client, departure.account, row.telegram_user_id, membership);
    const { rows: [result] } = await client.query<RemovalResult>(`INSERT INTO telegram_target_removals
      (id,account,telegram_user_id,chat_id,target_kind,target_value,title,check_approval)
      VALUES (coalesce($1, nextval('telegram_join_targets_id_seq')), $2,$3,$4,$5,$6,$7,$8)
      RETURNING id,status`, [row.id, departure.account, userId, row.chat_id, row.target_kind, row.target_value,
      row.title || '', departure.checkApproval]);
    if (!result) throw failure('INTERNAL');
    return result;
  });
}
