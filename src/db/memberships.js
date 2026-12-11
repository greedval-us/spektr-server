import { membershipCapture, membershipFilters } from '../config/membership-filters.js';
import { captureLimits, telegramPages } from '../config/telegram.js';
import { failure } from '../errors.js';
import { positiveId, requireAccountName } from '../request-validation.js';
import { isNegativeId } from '../validation.js';
import { transaction } from './pool.js';
import { coverTarget, recheckImportedTargets } from './target-coverage.js';

const invalidList = 'Invalid membership list argument.';

export function createMembershipStore(pool, { onMembershipsChanged } = {}) {
  async function identify(accountName, userId) {
    requireAccountName(accountName, invalidList);
    positiveId(userId, invalidList);
    const result = await pool.query(`
      WITH removed AS (
        DELETE FROM telegram_membership_snapshots WHERE account = $1 AND telegram_user_id <> $2 RETURNING 1
      )
      SELECT clock_timestamp()::text AS started_at, EXISTS (SELECT FROM removed) AS removed`, [accountName, userId]);
    if (result.rows[0].removed) await onMembershipsChanged?.(accountName);
    return result.rows[0].started_at;
  }

  async function replace(accountName, userId, memberships, startedAt = null) {
    requireAccountName(accountName, invalidList);
    positiveId(userId, invalidList);
    if (!Array.isArray(memberships)) throw failure('INVALID_ARGUMENT', invalidList);
    const published = await transaction(pool, async client => {
      await lockMembershipPublication(client, accountName);
      if (startedAt && (await client.query(`SELECT 1 FROM telegram_membership_snapshots
        WHERE account=$1 AND telegram_user_id=$2 AND last_conflict_exit_at >= $3::timestamptz`,
      [accountName, userId, startedAt])).rowCount) return false;
      // Updating this account row also serializes concurrent snapshot replacements.
      await client.query(`
        INSERT INTO telegram_membership_snapshots (account, telegram_user_id, synced_at, scan_started_at)
        VALUES ($1, $2, clock_timestamp(), coalesce($3::timestamptz, statement_timestamp()))
        ON CONFLICT (account) DO UPDATE SET telegram_user_id = EXCLUDED.telegram_user_id,
          synced_at = clock_timestamp(), scan_started_at = EXCLUDED.scan_started_at`, [accountName, userId, startedAt]);
      await client.query(`
        WITH incoming AS (
          SELECT * FROM jsonb_to_recordset($2::jsonb) AS m("chatId" bigint, title text, username text, kind text)
          WHERE NOT EXISTS (SELECT 1 FROM telegram_target_removals r JOIN telegram_membership_snapshots s
            ON s.account=r.account AND s.telegram_user_id=r.telegram_user_id
            WHERE r.account=$1 AND r.chat_id=m."chatId" AND r.finished_at >= s.scan_started_at)
        ), departed AS (
          DELETE FROM telegram_memberships m WHERE m.account = $1
            AND NOT EXISTS (SELECT 1 FROM incoming i WHERE i."chatId" = m.chat_id)
        )
        INSERT INTO telegram_memberships AS m (account, chat_id, title, username, kind)
        SELECT $1, "chatId", title, username, kind FROM incoming
        ON CONFLICT (account, chat_id) DO UPDATE
          SET title = EXCLUDED.title, username = EXCLUDED.username, kind = EXCLUDED.kind
          WHERE (m.title, m.username, m.kind) IS DISTINCT FROM (EXCLUDED.title, EXCLUDED.username, EXCLUDED.kind)`,
      [accountName, JSON.stringify(memberships)]);
      const linkless = await client.query(`SELECT t.* FROM telegram_join_targets t
        JOIN telegram_memberships m ON m.chat_id = t.chat_id AND m.account = $1
        WHERE t.status = 'needs_invite' ORDER BY t.id`, [accountName]);
      for (const row of linkless.rows) await coverTarget(client, row, { sessionNames: [accountName] });
      // Wake the owner of an accepted request as soon as its new snapshot is
      // published. The worker serializes the result with removals and aliases.
      await client.query(`UPDATE telegram_join_targets t SET next_join_at = greatest(now(), a.join_blocked_until)
        FROM telegram_membership_snapshots s JOIN telegram_memberships m USING (account)
        JOIN telegram_accounts a ON a.account = s.account AND a.telegram_user_id = s.telegram_user_id
        WHERE t.account = $1 AND t.status = 'awaiting_approval' AND t.chat_id = m.chat_id
          AND s.account = t.account AND s.telegram_user_id = $2
          AND s.scan_started_at >= coalesce(t.approval_requested_at,t.created_at)`, [accountName, userId]);
      await recheckImportedTargets(client, accountName);
      return true;
    });
    if (published) await onMembershipsChanged?.(accountName);
    return published;
  }

  async function list({ accountName, userId, beforeId = '', limit = 0, search = '', kind = '', capture = '' } = {}) {
    requireAccountName(accountName, invalidList);
    if (userId !== undefined) positiveId(userId, invalidList);
    if ((beforeId !== '' && !isNegativeId(beforeId)) || !Number.isInteger(limit) || limit < 0 || limit > telegramPages.maxSize ||
        typeof search !== 'string' || !search.isWellFormed() || search.includes('\0') || search.length > captureLimits.searchLength ||
        !membershipFilters.kind.includes(kind) || !membershipFilters.capture.includes(capture)) {
      throw failure('INVALID_ARGUMENT', invalidList);
    }
    const size = limit || telegramPages.defaultSize;
    const result = await pool.query(`
      SELECT s.synced_at, s.telegram_user_id, page.*
      FROM telegram_membership_snapshots s
      LEFT JOIN LATERAL (
        SELECT m.chat_id AS "chatId", m.title, m.username, m.kind, c.paused,
          p.id AS "scenarioId", p.name AS "scenarioName"
        FROM telegram_memberships m
        LEFT JOIN chat_capture_settings c ON c.account=m.account AND c.chat_id=m.chat_id AND c.telegram_user_id=s.telegram_user_id
        LEFT JOIN capture_scenarios p ON p.id=c.scenario_id
        WHERE m.account = s.account AND ($3::bigint IS NULL OR m.chat_id < $3)
          AND ($5 = '' OR strpos(lower(concat_ws(chr(10), m.title, '@' || m.username, m.chat_id::text, p.name)
            COLLATE pg_catalog.pg_c_utf8), lower($5 COLLATE pg_catalog.pg_c_utf8)) > 0)
          AND ($6 = '' OR m.kind = $6)
          AND ($7 = '' OR ($7 = '${membershipCapture.default}' AND c.account IS NULL)
            OR ($7 = '${membershipCapture.paused}' AND c.paused)
            OR ($7 = '${membershipCapture.scenario}' AND c.scenario_id IS NOT NULL))
        ORDER BY m.chat_id DESC LIMIT $4
      ) page ON true
      WHERE s.account = $1 AND ($2::bigint IS NULL OR s.telegram_user_id = $2)
      ORDER BY page."chatId" DESC`, [accountName, userId ?? null, beforeId || null, size + 1, search.trim(), kind, capture]);
    const memberships = result.rows.slice(0, size).filter(row => row.chatId !== null)
      .map(({ chatId, title, username, kind, paused, scenarioId, scenarioName }) => ({
        chatId, title, username, kind, ...(paused && { paused }), ...(scenarioId && { scenarioId, scenarioName }),
      }));
    return {
      memberships,
      ...(result.rowCount && { snapshotUserId: result.rows[0].telegram_user_id }),
      nextBeforeId: result.rowCount > size ? memberships.at(-1).chatId : '',
      syncedAt: result.rows[0]?.synced_at.toISOString() ?? '',
    };
  }

  return { identify, replace, list };
}

export function lockMembershipPublication(client, accountName) {
  return client.query("SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':spektr-snapshot:' || $1, 0))", [accountName]);
}
