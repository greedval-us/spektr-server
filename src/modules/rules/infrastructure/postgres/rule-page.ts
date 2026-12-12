import type { Pool, PoolClient } from 'pg';
import type { RulePageRequest } from '../../../../../.cache/grpc/spektr/v1/RulePageRequest.js';
import type { RulePage } from '../../../../../.cache/grpc/spektr/v1/RulePage.js';
import type { RuleCollection } from '../../../../../.cache/grpc/spektr/v1/RuleCollection.js';
import type { CatalogRule } from '../../../../../.cache/grpc/spektr/v1/CatalogRule.js';
import { ruleCatalogLimits, telegramPages } from '../../../../config/telegram.js';
import { failure } from '../../../../errors.js';
import { optionalId } from '../../application/catalog-input.js';
import { encodeRuleCursor, orderedRuleKeys, parseRuleCursor, type RuleCursor } from './rule-cursor.ts';
import { readCatalogSnapshot, sendDirectory } from '../../../../db/catalog-directory.ts';

const collectionRows = 'SELECT id::text, name, version::text FROM rule_collections ORDER BY name_key';
type CachedCount = { filter: string | null; revision: string; total: number };
type PageQuery = {
  filter: string | null; offset: number; limit: number; knownCollectionsVersion: string | undefined;
  previous: CachedCount | null; cursor: RuleCursor | null; directoryLimit: number | null;
};
type StoredPage = {
  revision: string | null; total: string; collectionsVersion: string | null;
  rules: (Required<CatalogRule> & { kind: 'phrase' | 'sender' })[]; collections: RuleCollection[];
};

function pageOptions(request: RulePageRequest) {
  const { offset = 0, limit = 0, collectionId, knownCollectionsVersion, cursor: token } = request;
  if (!Number.isInteger(offset) || offset < 0 || offset > ruleCatalogLimits.maxOffset ||
      (knownCollectionsVersion !== undefined && typeof knownCollectionsVersion !== 'string') ||
      !Number.isInteger(limit) || limit < 0 || limit > telegramPages.maxSize) throw failure('INVALID_ARGUMENT');
  const filter: string | null = optionalId(collectionId);
  // Only legacy clients omit the cursor. An empty token requests the first keyset page.
  return { filter, offset, size: limit || telegramPages.defaultSize, knownCollectionsVersion,
    keyset: token !== undefined, cursor: parseRuleCursor(token, filter) };
}

function buildPage(page: StoredPage, options: ReturnType<typeof pageOptions>) {
  const { cursor, keyset, size, filter } = options;
  const { revision, collectionsVersion, rules, collections } = page;
  if (cursor && cursor.revision !== revision) throw failure('ABORTED');
  if (keyset && collections.length > telegramPages.maxSize) throw failure('OUT_OF_RANGE');
  const more = keyset && rules.length > size;
  const last = more ? rules[size - 1] : undefined;
  const result = { rules: more ? rules.slice(0, size) : rules, collections, total: Number(page.total),
    ...(keyset && { nextCursor: last && revision ? encodeRuleCursor(revision, filter, last) : '' }),
    ...(collectionsVersion && { collectionsVersion }) };
  return result satisfies RulePage;
}

export class RulePageReader {
  readonly #pool: Pool;
  #count: CachedCount | null = null;

  constructor(pool: Pool) { this.#pool = pool; }

  async list(request: RulePageRequest = {}, db: Pool | PoolClient = this.#pool, streaming = false): Promise<RulePage> {
    const options = pageOptions(request);
    const { filter, offset, size, cursor, keyset, knownCollectionsVersion } = options;
    const previous = this.#count?.filter === filter ? this.#count : null;
    const directoryLimit = streaming ? 0 : keyset ? telegramPages.maxSize + 1 : null;
    const page = await queryPage(db, { filter, offset: keyset ? 0 : offset, limit: keyset ? size + 1 : size,
      knownCollectionsVersion, previous, cursor, directoryLimit });
    const result = buildPage(page, options);
    // A later read compares the revision in its own SQL snapshot, even if
    // concurrent requests published their cached counts out of order.
    if (page.revision != null) this.#count = { filter, revision: page.revision, total: result.total };
    return result;
  }

  stream(request: RulePageRequest, send: (page: RulePage) => Promise<void>) {
    return readCatalogSnapshot(this.#pool, async db => {
      const header = await this.list(request, db, true);
      await send(header);
      if (!header.collectionsVersion || header.collectionsVersion !== request.knownCollectionsVersion) {
        await sendDirectory<RuleCollection>(db, collectionRows, collections => send({ collections }));
      }
    });
  }
}

export function listRules(pool: Pool, request: RulePageRequest) {
  return new RulePageReader(pool).list(request);
}

async function queryPage(pool: Pool | PoolClient, query: PageQuery) {
  const { filter, offset, limit, knownCollectionsVersion, previous, cursor, directoryLimit } = query;
  // Older unversioned callers can also read a catalog from before migration 036.
  const directory = knownCollectionsVersion === undefined ? 'NULL::text'
    : "(SELECT 'directory-' || revision FROM rule_collection_state)";
  const parameters = [filter, limit, offset, knownCollectionsVersion ?? null,
    previous?.revision ?? null, previous?.total ?? null, directoryLimit];
  if (cursor) parameters.push(cursor.priority, cursor.id);
  const { rows: [page] } = await pool.query<StoredPage>(`
    WITH filtered AS (
      ${orderedRuleKeys(cursor)}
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
        (SELECT coalesce(json_agg(c), '[]') FROM (${collectionRows} LIMIT $7) c) END AS collections
    FROM directory
  `, parameters);
  if (!page) throw failure('INTERNAL');
  return page;
}
