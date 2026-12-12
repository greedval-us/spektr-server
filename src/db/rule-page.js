import { ruleCatalogLimits, telegramPages } from '../config/telegram.js';
import { failure } from '../errors.js';
import { optionalId } from '../rules/catalog-input.js';

export class RulePageReader {
  #pool;
  #count;

  constructor(pool) { this.#pool = pool; }

  async list(request = {}) {
    const { offset = 0, limit = 0, collectionId, knownCollectionsVersion } = request;
    const filter = optionalId(collectionId);
    const previous = this.#count?.filter === filter ? this.#count : null;
    const page = await queryPage(this.#pool, filter, offset, limit, knownCollectionsVersion, previous);
    const { revision, collectionsVersion, ...result } = page;
    const total = Number(page.total);
    // A later read compares the revision in its own SQL snapshot, even if
    // concurrent requests published their cached counts out of order.
    if (revision != null) this.#count = { filter, revision, total };
    if (collectionsVersion) result.collectionsVersion = collectionsVersion;
    return { ...result, total };
  }
}

export function listRules(pool, request) {
  return new RulePageReader(pool).list(request);
}

async function queryPage(pool, filter, offset, limit, knownCollectionsVersion, previous) {
  if (!Number.isInteger(offset) || offset < 0 || offset > ruleCatalogLimits.maxOffset ||
      (knownCollectionsVersion !== undefined && typeof knownCollectionsVersion !== 'string') ||
      !Number.isInteger(limit) || limit < 0 || limit > telegramPages.maxSize) throw failure('INVALID_ARGUMENT');
  // Older unversioned callers can also read a catalog from before migration 036.
  const directory = knownCollectionsVersion === undefined ? 'NULL::text'
    : "(SELECT 'directory-' || revision FROM rule_collection_state)";
  const { rows: [page] } = await pool.query(`
    WITH filtered AS (
      (SELECT id, 'phrase' AS kind, priority FROM monitored_phrases
       WHERE $1::bigint IS NULL OR collection_id = $1 ORDER BY priority DESC, id LIMIT ($2::bigint + $3::bigint))
      UNION ALL
      (SELECT user_id, 'sender', priority FROM monitored_telegram_users
       WHERE $1::bigint IS NULL OR collection_id = $1 ORDER BY priority DESC, user_id LIMIT ($2::bigint + $3::bigint))
    ), keys AS MATERIALIZED (
      SELECT * FROM filtered ORDER BY priority DESC, kind COLLATE "C", id LIMIT $2 OFFSET $3
    ), page AS (
      SELECT k.*, r.phrase AS value, r.comment, r.collection_id, r.enabled, r.version
      FROM keys k JOIN monitored_phrases r ON r.id = k.id WHERE k.kind = 'phrase'
      UNION ALL
      SELECT k.*, r.user_id::text, r.comment, r.collection_id, r.enabled, r.version
      FROM keys k JOIN monitored_telegram_users r ON r.user_id = k.id WHERE k.kind = 'sender'
    ), directory AS MATERIALIZED (
      SELECT ${directory} AS version, (SELECT to_jsonb(s)->>'revision' FROM rule_catalog_state s) AS revision
    )
    SELECT revision, CASE WHEN revision = $5::text THEN $6::bigint ELSE
      (SELECT count(*) FROM monitored_phrases WHERE $1::bigint IS NULL OR collection_id = $1) +
      (SELECT count(*) FROM monitored_telegram_users WHERE $1::bigint IS NULL OR collection_id = $1)
      END AS total,
      (SELECT coalesce(json_agg(json_build_object(
        'id', id::text, 'kind', kind, 'value', value, 'priority', priority, 'comment', comment,
        'collectionId', coalesce(collection_id::text, ''), 'enabled', enabled, 'version', version::text
      ) ORDER BY priority DESC, kind COLLATE "C", id), '[]') FROM page) AS rules,
      directory.version AS "collectionsVersion",
      CASE WHEN directory.version = $4 THEN '[]'::json ELSE
        (SELECT coalesce(json_agg(json_build_object('id', id::text, 'name', name, 'version', version::text) ORDER BY name_key), '[]')
         FROM rule_collections) END AS collections
    FROM directory
  `, [filter, limit || telegramPages.defaultSize, offset, knownCollectionsVersion ?? null,
    previous?.revision ?? null, previous?.total ?? null]);
  return page;
}
