import { failure } from '../../../../errors.js';
import { positiveId } from '../../../../request-validation.js';
import { catalogName, prepareRule, requireKind, saveId } from '../../application/catalog-input.js';
import { phraseKey } from '../../domain/index.js';
import { importRules } from './rule-import.js';
import { RulePageReader } from './rule-page.ts';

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

export function createRuleCatalog(pool, onChange) {
  const pages = new RulePageReader(pool);

  async function committed(write) {
    const result = await write;
    await onChange?.();
    return result;
  }

  async function saveRule(input = {}) {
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
    listRules: input => pages.list(input),
    streamRules: (input, send) => pages.stream(input, send),
    saveRule: input => committed(saveRule(input)),
    importRules: input => importRules(pool, input, saveRule, onChange),

    async deleteRule({ id, kind, version } = {}) {
      requireKind(kind);
      return committed(change(pool, kind === 'phrase' ? 'monitored_phrases' : 'monitored_telegram_users', id, version));
    },

    async saveCollection({ id, name, version } = {}) {
      const existing = saveId(id, version);
      const label = catalogName(name);
      const params = [label, phraseKey(label)];
      return committed(existing
        ? change(pool, 'rule_collections', existing, version, 'name=$3, name_key=$4', params)
        : mutate(pool, 'INSERT INTO rule_collections (name, name_key) VALUES ($1, $2)', params));
    },

    async deleteCollection({ id, version } = {}) {
      return committed(change(pool, 'rule_collections', id, version));
    },
  };
}
