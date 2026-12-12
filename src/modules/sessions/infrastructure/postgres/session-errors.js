import { telegramPages } from '../../../../config/telegram.js';
import { failure } from '../../../../errors.js';
import { requireAccountName } from '../../../../request-validation.js';
import { validFloodWaitSeconds } from '../../../../telegram/flood-wait.js';
import { isPositiveId } from '../../../../validation.js';
import { knownMethod, safeJournalReason } from './telegram-errors.js';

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
    context->'rpcCode' AS rpc_code, context->'retryAfterSeconds' AS wait_seconds, context->>'retryAt' AS retry_at
  FROM page ORDER BY id DESC LIMIT $4`;

function retryTimestamp(row) {
  if (typeof row.retry_at === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(row.retry_at)) {
    const timestamp = Date.parse(row.retry_at);
    if (Number.isFinite(timestamp) && new Date(timestamp).toISOString() === row.retry_at) return row.retry_at;
  }
  if (validFloodWaitSeconds(row.wait_seconds)) {
    return new Date(row.created_at.getTime() + row.wait_seconds * 1000).toISOString();
  }
  return '';
}

function entry(row) {
  const result = {
    id: row.id, occurredAt: row.created_at.toISOString(), operation: row.event.slice('telegram.'.length),
    method: knownMethod(row.method) ? row.method : '', reason: safeJournalReason(row.reason), retryAt: retryTimestamp(row),
  };
  if (Number.isInteger(row.rpc_code) && row.rpc_code >= 300 && row.rpc_code <= 599) result.rpcCode = row.rpc_code;
  return result;
}

const journalError = 'Invalid session journal request.';

export function createSessionErrorReader(pool, { listNames, onlineId }) {
  return async function list({ accountName, beforeId = '', limit = 0 } = {}) {
    requireAccountName(accountName, journalError);
    if ((beforeId !== '' && !isPositiveId(beforeId)) || !Number.isInteger(limit) || limit < 0 || limit > telegramPages.maxSize) {
      throw failure('INVALID_ARGUMENT', journalError);
    }
    if (!(await listNames()).includes(accountName)) throw failure('NOT_FOUND', journalError);
    const size = limit || telegramPages.defaultSize;
    const userId = onlineId(accountName);
    const { rows } = await pool.query(pageQuery, [accountName, userId ?? null, beforeId || null, size + (beforeId ? 2 : 1)]);
    if (userId !== onlineId(accountName)) throw failure('ABORTED', journalError);
    // Only continue if the previous page's last row still belongs to this session.
    if (beforeId && rows.shift()?.id !== beforeId) throw failure('ABORTED', journalError);
    const entries = rows.slice(0, size).map(entry);
    return { entries, nextBeforeId: rows.length > size ? entries.at(-1).id : '' };
  };
}
