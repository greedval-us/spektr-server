import { ruleCatalogLimits } from '../config/telegram.js';
import { failure } from '../errors.js';
import { prepareRule } from '../rules/catalog-input.js';

// Both inserts commit together. Input order determines which duplicate wins.
const insertBatch = `
  WITH incoming AS (
    SELECT * FROM jsonb_to_recordset($1::jsonb) AS item(
      ordinal int, kind text, value text, key text, priority int, comment text, "collectionId" bigint)
  ), phrases AS (
    INSERT INTO monitored_phrases (phrase, phrase_key, priority, comment, collection_id)
    SELECT value, key, priority, comment, "collectionId" FROM incoming WHERE kind='phrase'
    ORDER BY ordinal ON CONFLICT (phrase_key) DO NOTHING
    RETURNING 'phrase' AS kind, phrase AS value, priority, id, comment, collection_id
  ), senders AS (
    INSERT INTO monitored_telegram_users (user_id, priority, comment, collection_id)
    SELECT value::bigint, priority, comment, "collectionId" FROM incoming WHERE kind='sender'
    ORDER BY ordinal ON CONFLICT (user_id) DO NOTHING
    RETURNING 'sender' AS kind, user_id::text AS value, priority, user_id AS id, comment, collection_id
  ), inserted AS (
    SELECT * FROM phrases UNION ALL SELECT * FROM senders
  )
  SELECT count(*)::int AS added`;

// The main SELECT sees the pre-write snapshot, and RETURNING includes only
// the winning rows. Migration 036 advances the revision for both INSERT
// statements, even if one type was absent. Any other change forces a reload.
const importWithChanges = insertBatch + `,
    (SELECT state.revision FROM rule_catalog_state state) AS "baseRevision",
    json_agg(json_build_object(
      'kind', r.kind, 'value', r.value, 'priority', r.priority, 'ruleId', r.id::text,
      'comment', r.comment, 'collectionId', r.collection_id::text, 'collectionName', c.name
    )) AS additions
  FROM inserted r LEFT JOIN rule_collections c ON c.id = r.collection_id`;
const importCount = insertBatch + ' FROM inserted';
const importRevisionSteps = 2n;

export async function importRules(pool, { rules = [] } = {}, saveRule, onChange) {
  if (!Array.isArray(rules) || rules.length > ruleCatalogLimits.maxBatchEntries) throw failure('INVALID_ARGUMENT');
  const result = { added: 0, duplicates: 0, failedRow: 0, errorCode: '' };
  const items = [];
  for (const [index, rule] of rules.entries()) {
    try {
      if (!rule || (rule.id !== undefined && rule.id !== '')) throw failure('INVALID_ARGUMENT');
      items.push({ ordinal: index, ...prepareRule(rule) });
    } catch (error) {
      if (error.code !== 'INVALID_ARGUMENT') throw error;
      result.failedRow = index + 1;
      result.errorCode = error.code;
      break;
    }
  }
  if (!items.length) return result;
  let changes;
  try {
    const { rows: [batch] } = await pool.query(onChange ? importWithChanges : importCount, [JSON.stringify(items)]);
    result.added = batch.added;
    result.duplicates = items.length - batch.added;
    if (batch.baseRevision != null && batch.additions?.length === batch.added) {
      const { baseRevision, additions } = batch;
      changes = { baseRevision, additions, revision: String(BigInt(baseRevision) + importRevisionSteps) };
    }
  } catch (error) {
    // A deadlock between overlapping imports also rolls back the statement. Recover
    // the valid prefix and precise row number only for such definite failures.
    if (!['23503', '23514', '54000', '40P01'].includes(error.code)) throw error;
    for (const { ordinal } of items) {
      try {
        await saveRule(rules[ordinal]);
        result.added++;
      } catch (cause) {
        if (cause.code === 'ALREADY_EXISTS') result.duplicates++;
        else if (cause.code === 'INVALID_ARGUMENT' || cause.code === 'NOT_FOUND') {
          return { ...result, failedRow: ordinal + 1, errorCode: cause.code };
        } else throw cause;
      }
    }
  } finally {
    // The fallback can commit a prefix before reporting a bad row or losing the connection.
    if (result.added) await onChange?.(changes);
  }
  return result;
}
