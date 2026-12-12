import { phraseKey } from '../rules/index.js';
import { ruleCatalogLimits, telegramPages } from '../config/telegram.js';
import { importRules } from './rule-import.js';
import { failure } from '../errors.js';
import { positiveId } from '../request-validation.js';
import { isRulePriority } from '../validation.js';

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

function saveId(id, version) {
  const existing = optionalId(id);
  if (!existing && version !== undefined && version !== '') throw failure('INVALID_ARGUMENT');
  return existing;
}

function prepareRule({ id, version, kind, value, priority = 0, comment = '', collectionId }) {
  requireKind(kind);
  const existing = saveId(id, version);
  if (!isRulePriority(priority)) throw failure('INVALID_ARGUMENT');
  const normalized = kind === 'phrase' ? name(value) : positiveId(value);
  return {
    id: existing, kind, value: normalized, key: kind === 'phrase' ? phraseKey(normalized) : null,
    priority, comment: text(comment), collectionId: optionalId(collectionId),
  };
}

async function mutate(pool, sql, params, current) {
  try {
    const { rowCount } = await pool.query(sql, params);
    if (!rowCount) {
      const exists = current && await pool.query(current, [params[0]]);
      throw failure(exists?.rowCount ? 'ABORTED' : 'NOT_FOUND');
    }
  } catch (error) {
    if (error.code === '23505') throw failure('ALREADY_EXISTS');
    if (['23503', '23001'].includes(error.code) && error.constraint === 'capture_scenarios_collection_id_fkey') {
      throw failure('FAILED_PRECONDITION');
    }
    if (error.code === '23503') throw failure('NOT_FOUND');
    if (error.code === '23514' || error.code === '54000') throw failure('INVALID_ARGUMENT');
    throw error;
  }
  return {};
}

// Table and column names are fixed here. Values and the version read by
// the client are checked in the same statement as the actual change.
function change(pool, table, id, version, set, values = []) {
  positiveId(id);
  if (version === undefined || version === '') throw failure('FAILED_PRECONDITION');
  const key = table === 'monitored_telegram_users' ? 'user_id' : 'id';
  const operation = set ? `UPDATE ${table} SET ${set}` : `DELETE FROM ${table}`;
  return mutate(pool, `${operation} WHERE ${key}=$1 AND version=$2`, [id, positiveId(version), ...values],
    `SELECT 1 FROM ${table} WHERE ${key}=$1`);
}

export function createRuleCatalog(pool) {
  const catalog = {
    async listRules({ offset = 0, limit = 0, collectionId } = {}) {
      if (!Number.isInteger(offset) || offset < 0 || offset > ruleCatalogLimits.maxOffset ||
          !Number.isInteger(limit) || limit < 0 || limit > telegramPages.maxSize) throw failure('INVALID_ARGUMENT');
      // One snapshot gives consistent totals even when a page is empty after a concurrent deletion.
      const { rows: [page] } = await pool.query(`
        WITH filtered AS (
          SELECT id, 'phrase' AS kind, phrase AS value, priority, comment, collection_id, enabled, version
          FROM monitored_phrases WHERE $1::bigint IS NULL OR collection_id = $1
          UNION ALL
          SELECT user_id, 'sender', user_id::text, priority, comment, collection_id, enabled, version
          FROM monitored_telegram_users WHERE $1::bigint IS NULL OR collection_id = $1
        ), page AS (
          SELECT * FROM filtered ORDER BY priority DESC, kind COLLATE "C", id LIMIT $2 OFFSET $3
        )
        SELECT (SELECT count(*)::bigint FROM filtered) AS total,
          (SELECT coalesce(json_agg(json_build_object(
            'id', id::text, 'kind', kind, 'value', value, 'priority', priority, 'comment', comment,
            'collectionId', coalesce(collection_id::text, ''), 'enabled', enabled, 'version', version::text
          ) ORDER BY priority DESC, kind COLLATE "C", id), '[]') FROM page) AS rules,
          (SELECT coalesce(json_agg(json_build_object('id', id::text, 'name', name, 'version', version::text) ORDER BY name_key), '[]')
             FROM rule_collections) AS collections
      `, [optionalId(collectionId), limit || telegramPages.defaultSize, offset]);
      return { ...page, total: Number(page.total) };
    },

    async saveRule(input = {}) {
      const { id, kind, value, key, priority, comment, collectionId } = prepareRule(input);
      if (kind === 'phrase') {
        const params = [value, key, priority, comment, collectionId];
        return id
          ? change(pool, 'monitored_phrases', id, input.version,
              'phrase=$3, phrase_key=$4, priority=$5, comment=$6, collection_id=$7', params)
          : mutate(pool, `INSERT INTO monitored_phrases (phrase, phrase_key, priority, comment, collection_id)
                VALUES ($1, $2, $3, $4, $5)`, params);
      }
      const params = [value, priority, comment, collectionId];
      return id
        ? change(pool, 'monitored_telegram_users', id, input.version,
            'user_id=$3, priority=$4, comment=$5, collection_id=$6', params)
        : mutate(pool, `INSERT INTO monitored_telegram_users (user_id, priority, comment, collection_id)
              VALUES ($1, $2, $3, $4)`, params);
    },

    importRules: input => importRules(pool, input, prepareRule, catalog.saveRule),

    async deleteRule({ id, kind, version } = {}) {
      requireKind(kind);
      return change(pool, kind === 'phrase' ? 'monitored_phrases' : 'monitored_telegram_users', id, version);
    },

    async saveCollection({ id, name: rawName, version } = {}) {
      const existing = saveId(id, version);
      const label = name(rawName);
      const params = [label, phraseKey(label)];
      return existing
        ? change(pool, 'rule_collections', existing, version, 'name=$3, name_key=$4', params)
        : mutate(pool, 'INSERT INTO rule_collections (name, name_key) VALUES ($1, $2)', params);
    },

    async deleteCollection({ id, version } = {}) {
      return change(pool, 'rule_collections', id, version);
    },
  };
  return catalog;
}
