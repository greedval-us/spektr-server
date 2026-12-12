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
    ORDER BY ordinal ON CONFLICT (phrase_key) DO NOTHING RETURNING 1
  ), senders AS (
    INSERT INTO monitored_telegram_users (user_id, priority, comment, collection_id)
    SELECT value::bigint, priority, comment, "collectionId" FROM incoming WHERE kind='sender'
    ORDER BY ordinal ON CONFLICT (user_id) DO NOTHING RETURNING 1
  )
  SELECT ((SELECT count(*) FROM phrases) + (SELECT count(*) FROM senders))::int AS added`;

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
  try {
    const { rows: [batch] } = await pool.query(insertBatch, [JSON.stringify(items)]);
    result.added = batch.added;
    result.duplicates = items.length - batch.added;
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
    if (result.added) await onChange?.();
  }
  return result;
}
