// @ts-check
/** @import { Pool } from 'pg' */
/** @import { RuleAdditions } from '../../application/rule-index-manager.ts' */
/** @import { RuleKey } from '../../../../../.cache/grpc/spektr/v1/RuleKey.js' */
/** @import { CollectionKey } from '../../../../../.cache/grpc/spektr/v1/CollectionKey.js' */
/** @import { RuleCollection } from '../../../../../.cache/grpc/spektr/v1/RuleCollection.js' */
/** @import { ImportRulesRequest } from '../../../../../.cache/grpc/spektr/v1/ImportRulesRequest.js' */
/** @import { SaveRuleRequest } from '../../../../../.cache/grpc/spektr/v1/SaveRuleRequest.js' */
/** @import { RulePageRequest } from '../../../../../.cache/grpc/spektr/v1/RulePageRequest.js' */
/** @import { RulePage } from '../../../../../.cache/grpc/spektr/v1/RulePage.js' */
import { failure } from '../../../../errors.js';
import { isCollectionNameSizeValid } from '../../../../contracts/limits.js';
import { positiveId } from '../../../../request-validation.js';
import { catalogName, prepareRule, requireKind, saveId } from '../../application/catalog-input.js';
import { phraseKey } from '../../domain/index.js';
import { hasErrorCode, importRules } from './rule-import.js';
import { RulePageReader } from './rule-page.ts';

/** @param {Pool} pool @param {string} sql @param {unknown[]} params @param {string} [current] */
async function mutate(pool, sql, params, current) {
  try {
    const { rowCount } = await pool.query(sql, params);
    if (!rowCount) {
      const exists = current ? await pool.query(current, [params[0]]) : null;
      throw failure(exists?.rowCount ? 'ABORTED' : 'NOT_FOUND');
    }
  } catch (error) {
    if (!hasErrorCode(error)) throw error;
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
/**
 * @param {Pool} pool @param {'monitored_phrases' | 'monitored_telegram_users' | 'rule_collections'} table
 * @param {string | undefined} id @param {string | undefined} version @param {string} [set] @param {unknown[]} [values]
 */
function change(pool, table, id, version, set, values = []) {
  positiveId(id);
  if (version === undefined || version === '') throw failure('FAILED_PRECONDITION');
  const key = table === 'monitored_telegram_users' ? 'user_id' : 'id';
  const operation = set ? `UPDATE ${table} SET ${set}` : `DELETE FROM ${table}`;
  return mutate(pool, `${operation} WHERE ${key}=$1 AND version=$2`, [id, positiveId(version), ...values],
    `SELECT 1 FROM ${table} WHERE ${key}=$1`);
}

/** @param {Pool} pool @param {(changes?: RuleAdditions) => Promise<void>} [onChange] */
export function createRuleCatalog(pool, onChange) {
  const pages = new RulePageReader(pool);

  /** @template T @param {Promise<T>} write */
  async function committed(write) {
    const result = await write;
    await onChange?.();
    return result;
  }

  /** @param {SaveRuleRequest} [input] */
  async function writeRule(input = {}) {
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
  }

  return {
    /** @param {number} offset */
    async listPriorities(offset) {
      /** @type {{ rows: { priority: number }[] }} */
      const { rows } = await pool.query(`SELECT priority FROM monitored_phrases
        UNION SELECT priority FROM monitored_telegram_users
        ORDER BY priority DESC LIMIT 101 OFFSET $1`, [offset]);
      return { priorities: rows.slice(0, 100).map(row => row.priority), more: rows.length > 100 };
    },
    /** @param {RulePageRequest} [input] */
    listRules: input => pages.list(input),
    /** @param {RulePageRequest} input @param {(page: RulePage) => Promise<void>} send */
    streamRules: (input, send) => pages.stream(input, send),
    /** @param {SaveRuleRequest} [input] */
    async saveRule(input = {}) {
      // The batch writer already locks the base revision and returns the inserted
      // rows with their collection labels. Edits and query-only stores need a reload.
      if (input.id || !onChange || !pool.connect) return committed(writeRule(input));
      const result = await importRules(pool, { rules: [input] }, writeRule, onChange);
      if (result.failedRow) throw failure(result.errorCode);
      if (result.duplicates) throw failure('ALREADY_EXISTS');
      return {};
    },
    /** @param {ImportRulesRequest} input */
    importRules: input => importRules(pool, input, writeRule, onChange),

    /** @param {RuleKey} [input] */
    async deleteRule({ id, kind, version } = {}) {
      requireKind(kind);
      return committed(change(pool, kind === 'phrase' ? 'monitored_phrases' : 'monitored_telegram_users', id, version));
    },

    /** @param {RuleCollection} [input] */
    async saveCollection({ id, name, version } = {}) {
      const existing = saveId(id, version);
      const label = catalogName(name);
      if (!isCollectionNameSizeValid(label)) throw failure('INVALID_ARGUMENT');
      const params = [label, phraseKey(label)];
      return committed(existing
        ? change(pool, 'rule_collections', existing, version, 'name=$3, name_key=$4', params)
        : mutate(pool, 'INSERT INTO rule_collections (name, name_key) VALUES ($1, $2)', params));
    },

    /** @param {CollectionKey} [input] */
    async deleteCollection({ id, version } = {}) {
      return committed(change(pool, 'rule_collections', id, version));
    },
  };
}
