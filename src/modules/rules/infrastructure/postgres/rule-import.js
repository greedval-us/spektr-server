// @ts-check
/** @import { Pool } from 'pg' */
/** @import { RuleAdditions } from '../../application/rule-index-manager.ts' */
/** @import { Rule } from '../../domain/rule.ts' */
/** @import { ImportRulesRequest } from '../../../../../.cache/grpc/spektr/v1/ImportRulesRequest.js' */
/** @import { SaveRuleRequest } from '../../../../../.cache/grpc/spektr/v1/SaveRuleRequest.js' */
/** @typedef {{added: number, additions?: Rule[] | null, changes?: RuleAdditions}} Batch */
import { ruleCatalogLimits } from '../../../../config/telegram.js';
import { failure } from '../../../../errors.js';
import { transaction } from '../../../../db/pool.js';
import { readRuleRevision } from './rules.js';
import { prepareRule } from '../../application/catalog-input.js';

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

const importWithChanges = insertBatch + `,
    json_agg(json_build_object(
      'kind', r.kind, 'value', r.value, 'priority', r.priority, 'ruleId', r.id::text,
      'comment', r.comment, 'collectionId', r.collection_id::text, 'collectionName', c.name
    )) AS additions
  FROM inserted r LEFT JOIN rule_collections c ON c.id = r.collection_id`;
const importCount = insertBatch + ' FROM inserted';

/** @param {unknown} error @returns {error is {code:string, constraint?:unknown}} */
export function hasErrorCode(error) {
  return error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string';
}

// A writer which committed before our lock must be reflected in the base.
// The first batch has no state row yet, so it always uses a full refresh.
/** @param {Pool} pool @param {string[]} params @returns {Promise<Batch>} */
async function trackedBatch(pool, params) {
  return transaction(pool, async db => {
    /** @type {{rows: {revision:string}[]}} */
    const { rows: [state] } = await db.query('SELECT revision FROM rule_catalog_state FOR UPDATE');
    /** @type {{rows: Batch[]}} */
    const { rows: [batch] } = await db.query(importWithChanges, params);
    if (!batch) throw failure('INTERNAL');
    if (state && batch.added && batch.additions?.length === batch.added) {
      const revision = await readRuleRevision(db);
      if (revision !== null && revision !== state.revision) {
        batch.changes = { baseRevision: state.revision, revision, additions: batch.additions };
      }
    }
    return batch;
  });
}

/**
 * @param {Pool} pool @param {ImportRulesRequest} request
 * @param {(rule: SaveRuleRequest) => Promise<unknown>} saveRule
 * @param {(changes?: RuleAdditions) => Promise<void>} [onChange]
 */
export async function importRules(pool, { rules = [] } = {}, saveRule, onChange) {
  if (!Array.isArray(rules) || rules.length > ruleCatalogLimits.maxBatchEntries) throw failure('INVALID_ARGUMENT');
  const result = { added: 0, duplicates: 0, failedRow: 0, errorCode: '' };
  const items = [];
  for (const [index, rule] of rules.entries()) {
    try {
      if (!rule || (rule.id !== undefined && rule.id !== '')) throw failure('INVALID_ARGUMENT');
      items.push({ ordinal: index, ...prepareRule(rule) });
    } catch (error) {
      if (!hasErrorCode(error) || error.code !== 'INVALID_ARGUMENT') throw error;
      result.failedRow = index + 1;
      result.errorCode = error.code;
      break;
    }
  }
  if (!items.length) return result;
  /** @type {RuleAdditions | undefined} */
  let changes;
  try {
    const params = [JSON.stringify(items)];
    /** @type {Batch | undefined} */
    const batch = onChange ? await trackedBatch(pool, params) : (await pool.query(importCount, params)).rows[0];
    if (!batch) throw failure('INTERNAL');
    result.added = batch.added;
    result.duplicates = items.length - batch.added;
    changes = batch.changes;
  } catch (error) {
    // A deadlock between overlapping imports also rolls back the statement. Recover
    // the valid prefix and precise row number only for such definite failures.
    if (!hasErrorCode(error) || !['23503', '23514', '54000', '40P01'].includes(error.code)) throw error;
    for (const { ordinal } of items) {
      try {
        const rule = rules[ordinal];
        if (!rule) throw failure('INVALID_ARGUMENT');
        await saveRule(rule);
        result.added++;
      } catch (cause) {
        if (!hasErrorCode(cause)) throw cause;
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
