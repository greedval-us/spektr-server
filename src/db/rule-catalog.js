import { phraseKey } from '../rules/index.js';
import { ruleCatalogLimits, telegramPages } from '../config/telegram.js';
import { isPositiveId, isRulePriority } from '../validation.js';

function failure(code) {
  return Object.assign(new Error(code), { code });
}

function positiveId(id) {
  if (!isPositiveId(id)) {
    throw failure('INVALID_ARGUMENT');
  }
  return id;
}

function optionalId(id) {
  return id === undefined || id === '' ? null : positiveId(id);
}

function text(value) {
  if (typeof value !== 'string' || value.includes('\0') || !value.isWellFormed()) throw failure('INVALID_ARGUMENT');
  return value;
}

function name(value) {
  const trimmed = text(value).trim().normalize('NFC');
  if (!trimmed) throw failure('INVALID_ARGUMENT');
  return trimmed;
}

function requireKind(kind) {
  if (kind !== 'phrase' && kind !== 'sender') throw failure('INVALID_ARGUMENT');
}

// Use each statement's affected-row count for missing records. Database constraints
// also arbitrate duplicate or stale writes from concurrent clients.
async function mutate(pool, sql, params) {
  try {
    const { rowCount } = await pool.query(sql, params);
    if (!rowCount) throw failure('NOT_FOUND');
  } catch (error) {
    if (error.code === '23505') throw failure('ALREADY_EXISTS');
    if (error.code === '23503') {
      throw failure(error.constraint === 'capture_scenarios_collection_id_fkey' ? 'FAILED_PRECONDITION' : 'NOT_FOUND');
    }
    if (error.code === '23514' || error.code === '54000') throw failure('INVALID_ARGUMENT');
    throw error;
  }
  return {};
}

export function createRuleCatalog(pool) {
  const catalog = {
    async listRules({ offset = 0, limit = 0, collectionId } = {}) {
      if (!Number.isInteger(offset) || offset < 0 || offset > ruleCatalogLimits.maxOffset ||
          !Number.isInteger(limit) || limit < 0 || limit > telegramPages.maxSize) throw failure('INVALID_ARGUMENT');
      // One snapshot gives consistent totals even when a page is empty after a concurrent deletion.
      const { rows: [page] } = await pool.query(`
        WITH filtered AS (
          SELECT id, 'phrase' AS kind, phrase AS value, priority, comment, collection_id, enabled
          FROM monitored_phrases WHERE $1::bigint IS NULL OR collection_id = $1
          UNION ALL
          SELECT user_id, 'sender', user_id::text, priority, comment, collection_id, enabled
          FROM monitored_telegram_users WHERE $1::bigint IS NULL OR collection_id = $1
        ), page AS (
          SELECT * FROM filtered ORDER BY priority DESC, kind COLLATE "C", id LIMIT $2 OFFSET $3
        )
        SELECT (SELECT count(*)::bigint FROM filtered) AS total,
          (SELECT coalesce(json_agg(json_build_object(
            'id', id::text, 'kind', kind, 'value', value, 'priority', priority, 'comment', comment,
            'collectionId', coalesce(collection_id::text, ''), 'enabled', enabled
          ) ORDER BY priority DESC, kind COLLATE "C", id), '[]') FROM page) AS rules,
          (SELECT coalesce(json_agg(json_build_object('id', id::text, 'name', name) ORDER BY name_key), '[]')
             FROM rule_collections) AS collections
      `, [optionalId(collectionId), limit || telegramPages.defaultSize, offset]);
      return { ...page, total: Number(page.total) };
    },

    async saveRule({ id, kind, value, priority = 0, comment = '', collectionId } = {}) {
      requireKind(kind);
      const existing = optionalId(id);
      const collection = optionalId(collectionId);
      if (!isRulePriority(priority)) throw failure('INVALID_ARGUMENT');
      text(comment);
      if (kind === 'phrase') {
        const phrase = name(value);
        const params = [phrase, phraseKey(phrase), priority, comment, collection];
        return existing
          ? mutate(pool, `UPDATE monitored_phrases SET phrase=$1, phrase_key=$2, priority=$3,
                comment=$4, collection_id=$5 WHERE id=$6`, [...params, existing])
          : mutate(pool, `INSERT INTO monitored_phrases (phrase, phrase_key, priority, comment, collection_id)
                VALUES ($1, $2, $3, $4, $5)`, params);
      }
      const params = [positiveId(value), priority, comment, collection];
      return existing
        ? mutate(pool, `UPDATE monitored_telegram_users SET user_id=$1, priority=$2,
              comment=$3, collection_id=$4 WHERE user_id=$5`, [...params, existing])
        : mutate(pool, `INSERT INTO monitored_telegram_users (user_id, priority, comment, collection_id)
              VALUES ($1, $2, $3, $4)`, params);
    },

    async importRules({ rules = [] } = {}) {
      if (!Array.isArray(rules) || rules.length > ruleCatalogLimits.maxBatchEntries) throw failure('INVALID_ARGUMENT');
      let added = 0, duplicates = 0;
      for (const [index, rule] of rules.entries()) {
        try {
          if (!rule || (rule.id !== undefined && rule.id !== '')) throw failure('INVALID_ARGUMENT');
          await catalog.saveRule(rule);
          added++;
        } catch (error) {
          if (error.code === 'ALREADY_EXISTS') duplicates++;
          else if (error.code === 'INVALID_ARGUMENT' || error.code === 'NOT_FOUND') {
            return { added, duplicates, failedRow: index + 1, errorCode: error.code };
          } else throw error;
        }
      }
      return { added, duplicates, failedRow: 0, errorCode: '' };
    },

    async deleteRule({ id, kind } = {}) {
      requireKind(kind);
      const sql = kind === 'phrase' ? 'DELETE FROM monitored_phrases WHERE id=$1'
        : 'DELETE FROM monitored_telegram_users WHERE user_id=$1';
      return mutate(pool, sql, [positiveId(id)]);
    },

    async saveCollection({ id, name: rawName } = {}) {
      const existing = optionalId(id);
      const label = name(rawName);
      const params = [label, phraseKey(label)];
      return existing
        ? mutate(pool, 'UPDATE rule_collections SET name=$1, name_key=$2 WHERE id=$3', [...params, existing])
        : mutate(pool, 'INSERT INTO rule_collections (name, name_key) VALUES ($1, $2)', params);
    },

    async deleteCollection({ id } = {}) {
      return mutate(pool, 'DELETE FROM rule_collections WHERE id=$1', [positiveId(id)]);
    },
  };
  return catalog;
}
