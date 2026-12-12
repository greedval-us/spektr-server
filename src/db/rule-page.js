import { ruleCatalogLimits, telegramPages } from '../config/telegram.js';
import { failure } from '../errors.js';
import { optionalId } from '../rules/catalog-input.js';

export async function listRules(pool, { offset = 0, limit = 0, collectionId } = {}) {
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
}
