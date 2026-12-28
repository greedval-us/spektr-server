import { telegramPages } from '../../../../config/telegram.js';
import { failure } from '../../../../errors.js';
import { requireAccountName } from '../../../../request-validation.js';
import { validFloodWaitSeconds } from '../../../../telegram/flood-wait.js';
import { isPositiveId, isNegativeId } from '../../../../validation.js';
import { knownMethod, safeJournalReason } from './telegram-errors.js';

/** @typedef {{
 * id: string, created_at: Date, event: string, method: unknown, reason: unknown,
 * chat_id: unknown, stage: unknown, rpc_code: unknown, wait_seconds: unknown, retry_at: unknown
 * }} JournalRow */

const events = "('telegram.login','telegram.connect','telegram.rpc','telegram.updates')";
const filters = `level IN ('warn','error') AND event IN ${events} AND ($3::bigint IS NULL OR id <= $3)`;
const pageQuery = `
  WITH identity AS (
    SELECT coalesce($2::text, CASE
      WHEN a.telegram_user_id IS NULL OR s.telegram_user_id IS NULL OR a.telegram_user_id = s.telegram_user_id
      THEN coalesce(a.telegram_user_id, s.telegram_user_id)::text END) AS uid
    FROM (VALUES ($1::text)) scope(name)
    LEFT JOIN telegram_accounts a ON a.account = scope.name
    LEFT JOIN telegram_membership_snapshots s ON s.account = scope.name
  ), page AS (
    (SELECT id, created_at, event, context FROM server_logs WHERE account = $1 AND ${filters}
       AND ((context->>'userId' IS NULL AND event IN ('telegram.login','telegram.connect'))
         OR context->>'userId' = (SELECT uid FROM identity))
     ORDER BY id DESC LIMIT $4)
    UNION ALL
    (SELECT id, created_at, event, context FROM server_logs WHERE account IS NULL AND ${filters}
       AND context->>'userId' = (SELECT uid FROM identity)
     ORDER BY id DESC LIMIT $4)
  )
  SELECT id, created_at, event, context->>'method' AS method, context->>'reason' AS reason,
    context->>'chatId' AS chat_id, context->>'stage' AS stage,
    context->'rpcCode' AS rpc_code, context->'retryAfterSeconds' AS wait_seconds, context->>'retryAt' AS retry_at
  FROM page ORDER BY id DESC LIMIT $4`;

/** @param {JournalRow} row */
function retryTimestamp(row) {
  if (typeof row.retry_at === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(row.retry_at)) {
    const timestamp = Date.parse(row.retry_at);
    if (Number.isFinite(timestamp) && new Date(timestamp).toISOString() === row.retry_at) return row.retry_at;
  }
  if (typeof row.wait_seconds === 'number' && validFloodWaitSeconds(row.wait_seconds)) {
    return new Date(row.created_at.getTime() + row.wait_seconds * 1000).toISOString();
  }
  return '';
}

/** @param {JournalRow} row */
function entry(row) {
  const result = {
    id: row.id, occurredAt: row.created_at.toISOString(), operation: row.event.slice('telegram.'.length),
    ...(isNegativeId(row.chat_id) && { chatId: row.chat_id,
      stage: row.stage === 'membership' || row.stage === 'resolve' ? row.stage : 'read' }),
    method: knownMethod(row.method) ? row.method : '', reason: safeJournalReason(row.reason), retryAt: retryTimestamp(row),
  };
  return typeof row.rpc_code === 'number' && Number.isInteger(row.rpc_code) && row.rpc_code >= 300 && row.rpc_code <= 599
    ? { ...result, rpcCode: row.rpc_code } : result;
}

const journalError = 'Invalid session journal request.';

/** @param {import('pg').Pool} pool
 * @param {{listNames(): Promise<string[]>, onlineId(name: string): string | undefined}} directory */
export function createSessionErrorReader(pool, { listNames, onlineId }) {
  /** @param {{accountName?: string, beforeId?: string, limit?: number}} [input] */
  return async function list({ accountName = '', beforeId = '', limit = 0 } = {}) {
    requireAccountName(accountName, journalError);
    if ((beforeId !== '' && !isPositiveId(beforeId)) || !Number.isInteger(limit) || limit < 0 || limit > telegramPages.maxSize) {
      throw failure('INVALID_ARGUMENT', journalError);
    }
    if (!(await listNames()).includes(accountName)) throw failure('NOT_FOUND', journalError);
    const size = limit || telegramPages.defaultSize;
    const userId = onlineId(accountName);
    /** @type {import('pg').QueryResult<JournalRow>} */
    const { rows } = await pool.query(pageQuery, [accountName, userId ?? null, beforeId || null, size + (beforeId ? 2 : 1)]);
    if (userId !== onlineId(accountName)) throw failure('ABORTED', journalError);
    // Only continue if the previous page's last row still belongs to this session.
    if (beforeId && rows.shift()?.id !== beforeId) throw failure('ABORTED', journalError);
    const entries = rows.slice(0, size).map(entry);
    return { entries, nextBeforeId: rows.length > size ? entries.at(-1)?.id ?? '' : '' };
  };
}
