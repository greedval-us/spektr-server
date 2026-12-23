import type { SqlConnection as Connection } from '../../../../db/session-locks.ts';
import type { Session, TargetRow, TargetStatus } from '../../domain/target.ts';
import { targetStatus, canAttemptJoin, isCovered } from '../../../../contracts/targets.js';

type Options = { chatId?: string; owner?: Session | null; sessionNames?: string[] | null };
type Lookup = { chatId: string; username: null } | { chatId: null; username: string };
type Member = { account: string; user_id: string; chat_id: string; observed_at: string; registered: boolean };

// An old snapshot must not claim a chat for a replaced account or a user
// already registered under a different name. Both evidence queries use this check.
const eligibleIdentity = `(a.account IS NULL OR a.telegram_user_id = e.user_id)
  AND NOT EXISTS (SELECT 1 FROM telegram_accounts other WHERE other.telegram_user_id = e.user_id AND other.account <> e.account)`;

// Alias t is the assigned target. An older scan or a replacement identity proves nothing.
export const missingMembership = `t.status IN ('joined','already_member') AND t.chat_id IS NOT NULL
  AND EXISTS (SELECT FROM telegram_membership_snapshots s JOIN telegram_accounts a USING(account,telegram_user_id)
    WHERE s.account=t.account AND s.scan_started_at>coalesce(t.membership_observed_at,t.created_at)
      AND NOT EXISTS (SELECT FROM telegram_memberships m WHERE m.account=t.account AND m.chat_id=t.chat_id))`;

const unfinished = (status: TargetStatus) => canAttemptJoin(status) || status === targetStatus.needsInvite;
const pendingFields = `status = CASE WHEN target_kind = 'chat_id' THEN 'needs_invite' ELSE 'pending' END,
  account = NULL, chat_id = CASE WHEN target_kind = 'chat_id' THEN chat_id END,
  membership_observed_at = NULL, next_join_at = now(), join_failures = 0`;

// Only a complete scan started after an observation can establish departure.
function updateDeparted(client: Connection, fields: string, scope: string, values: unknown[], returnUpdated = false) {
  return client.query<TargetRow>(`
    UPDATE telegram_join_targets t SET ${fields}, recheck_membership = false
    FROM telegram_accounts a JOIN telegram_membership_snapshots s ON s.account = a.account
    WHERE ${scope} AND t.account = a.account AND t.status IN ('joined', 'already_member')
      AND s.scan_started_at > coalesce(t.membership_observed_at, t.created_at)
      AND (s.telegram_user_id <> a.telegram_user_id OR NOT EXISTS (
        SELECT 1 FROM telegram_memberships m WHERE m.account = s.account AND m.chat_id = t.chat_id
      ))
    ${returnUpdated ? 'RETURNING t.*' : ''}`, values);
}

export async function reopenDepartedTarget(client: Connection, row: TargetRow): Promise<TargetRow> {
  if (row.status === targetStatus.left) {
    if (!row.account) {
      // Detached aliases retain their peer ID when another reference owns the queue entry.
      const canonical = await client.query<TargetRow>(`SELECT * FROM telegram_join_targets WHERE chat_id = $1 AND id <> $2
        AND target_kind <> 'chat_id' AND status NOT IN ('left','failed')
        ORDER BY (status IN ('joined','already_member')) DESC, id LIMIT 1`, [row.chat_id, row.id]);
      if (canonical.rows[0]) return reopenDepartedTarget(client, canonical.rows[0]);
    }
    const updated = await client.query<TargetRow>(`UPDATE telegram_join_targets SET ${pendingFields}, recheck_membership = false
      WHERE id = $1 AND status = 'left' RETURNING *`, [row.id]);
    return updated.rows[0] ?? row;
  }
  if (!isCovered(row.status)) return row;
  const updated = await updateDeparted(client, pendingFields, 't.id = $1 AND t.status = $2 AND t.account = $3 AND t.chat_id = $4',
    [row.id, row.status, row.account, row.chat_id], true);
  return updated.rows[0] ?? row;
}

// Preserve the old reference and peer for history without scheduling its link as another job.
export async function releaseDepartedAlias(client: Connection, chatId: string, currentId: string) {
  const updated = await updateDeparted(client, "status = 'left'", "t.chat_id = $1 AND t.id <> $2 AND t.status = 'joined'",
    [chatId, currentId]);
  return (updated.rowCount ?? 0) > 0;
}

export function recheckImportedTargets(client: Connection, accountName: string) {
  return reconcileReadyReimports(client, [accountName]);
}

export async function reconcileReadyReimports(client: Connection, sessionNames: string[]) {
  if (!sessionNames.length) return 0;
  const reopened = await updateDeparted(client, pendingFields, 't.account = ANY($1::text[]) AND t.recheck_membership', [sessionNames]);
  // Confirmed members keep their original status and assignment. Never clear a
  // request using a scan that could predate its last successful join.
  await client.query(`
    UPDATE telegram_join_targets t SET recheck_membership = false
    FROM telegram_accounts a JOIN telegram_membership_snapshots s
      ON s.account = a.account AND s.telegram_user_id = a.telegram_user_id
    WHERE t.account = ANY($1::text[]) AND t.account = a.account AND t.recheck_membership
      AND t.status IN ('joined', 'already_member')
      AND s.scan_started_at > coalesce(t.membership_observed_at, t.created_at)
      AND EXISTS (SELECT 1 FROM telegram_memberships m WHERE m.account = s.account AND m.chat_id = t.chat_id)`, [sessionNames]);
  return reopened.rowCount ?? 0;
}

function coverageLookup(row: TargetRow, chatId = ''): Lookup | null {
  if (!unfinished(row.status) || (chatId && row.chat_id && chatId !== row.chat_id)) return null;
  const knownChat = chatId || row.chat_id;
  if (knownChat) return { chatId: knownChat, username: null };
  if (row.target_kind !== 'username' || !row.target_value) return null;
  return { chatId: null, username: row.target_value };
}

async function readEvidence(client: Connection, { chatId, username }: Lookup, { owner, sessionNames = null }: Options) {
  const matches = await client.query<Member>(`
    WITH evidence AS (
      SELECT $3::text AS account, $4::bigint AS user_id, $1::bigint AS chat_id, clock_timestamp() AS observed_at, 0 AS priority
      WHERE $3 IS NOT NULL AND $4 IS NOT NULL AND $1 IS NOT NULL
      UNION ALL
      SELECT m.account, s.telegram_user_id, m.chat_id, s.synced_at, 1
      FROM telegram_memberships m JOIN telegram_membership_snapshots s USING (account)
      WHERE m.chat_id = $1 OR (m.username <> '' AND lower(m.username COLLATE "C") = $2)
      UNION ALL
      SELECT t.account, a.telegram_user_id, t.chat_id, coalesce(t.membership_observed_at, t.created_at), 2
      FROM telegram_join_targets t JOIN telegram_accounts a USING (account)
      LEFT JOIN telegram_membership_snapshots s ON s.account = t.account
      WHERE t.chat_id = $1 AND t.status IN ('joined', 'already_member')
        AND (s.account IS NULL OR (s.telegram_user_id = a.telegram_user_id
          AND (s.scan_started_at IS NULL OR s.scan_started_at <= coalesce(t.membership_observed_at, t.created_at))))
    )
    SELECT e.account, e.user_id, e.chat_id, e.observed_at::text, a.account IS NOT NULL AS registered
    FROM evidence e LEFT JOIN telegram_accounts a ON a.account = e.account
    WHERE ($6::text[] IS NULL OR e.account = ANY($6)) AND ${eligibleIdentity}
    ORDER BY e.priority, e.account COLLATE "C", e.chat_id LIMIT $5`,
  [chatId, username, owner?.accountName ?? null, owner?.userId ?? null, chatId ? 1 : null, sessionNames]);
  return matches.rows;
}

// Independent transfers have no joined target or live inspection. Their only
// possible evidence is a matching snapshot, ordered just like readEvidence.
export async function snapshotOwners(client: Connection, chatIds: string[], sessionNames: string[] | null) {
  const { rows } = await client.query<Pick<Member, 'chat_id' | 'account' | 'user_id' | 'registered'>>(`
    WITH evidence AS (
      SELECT m.chat_id, m.account, s.telegram_user_id AS user_id
      FROM telegram_memberships m JOIN telegram_membership_snapshots s USING (account)
      WHERE m.chat_id = ANY($1::bigint[]) AND ($2::text[] IS NULL OR m.account = ANY($2))
    )
    SELECT DISTINCT ON (e.chat_id) e.chat_id, e.account, e.user_id, a.account IS NOT NULL AS registered
    FROM evidence e LEFT JOIN telegram_accounts a ON a.account = e.account
    WHERE ${eligibleIdentity}
    ORDER BY e.chat_id, e.account COLLATE "C"`, [chatIds, sessionNames]);
  return rows;
}

function selectMember(matches: Member[]) {
  const member = matches[0];
  if (!member) return null;
  // A username may have moved between chats since an offline snapshot. Resolve
  // it to a Telegram peer before selecting an owner when snapshots disagree.
  return matches.some(match => match.chat_id !== member.chat_id) ? null : member;
}

async function registerMember(client: Connection, member: Member, owner?: Session | null) {
  const verified = owner?.accountName === member.account && owner.userId === member.user_id;
  await client.query(`
    INSERT INTO telegram_accounts (account, telegram_user_id, accepts_joins)
    SELECT $1::text, $2::bigint, true WHERE $3::boolean OR EXISTS (
      SELECT 1 FROM telegram_membership_snapshots s WHERE s.account = $1 AND s.telegram_user_id = $2 FOR KEY SHARE)
    ON CONFLICT DO NOTHING`, [member.account, member.user_id, verified]);
}

// Both the import path and the worker may see a target before the other one
// claims it. Only update the exact state inspected by this caller.
async function saveCoverage(client: Connection, row: TargetRow, member: Member) {
  const updated = await client.query<TargetRow>(`
    UPDATE telegram_join_targets t SET account = a.account, chat_id = $3, status = 'already_member', join_failures = 0,
      recheck_membership = false,
      membership_observed_at = $8
    FROM telegram_accounts a WHERE a.account = $1 AND a.telegram_user_id = $2
      AND t.id = $4 AND t.status = $5 AND t.account IS NOT DISTINCT FROM $6::text
      AND t.chat_id IS NOT DISTINCT FROM $7::bigint RETURNING t.*`,
  [member.account, member.user_id, member.chat_id, row.id, row.status, row.account, row.chat_id, member.observed_at]);
  return updated.rows[0] ?? null;
}

export async function coverTarget(client: Connection, row: TargetRow, options: Options = {}) {
  const lookup = coverageLookup(row, options.chatId);
  if (!lookup) return null;
  const member = selectMember(await readEvidence(client, lookup, options));
  if (!member) return null;
  if (!member.registered) await registerMember(client, member, options.owner);
  return saveCoverage(client, row, member);
}
