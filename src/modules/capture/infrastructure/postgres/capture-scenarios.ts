import type { Pool, PoolClient } from 'pg';
import type { Catalog, Revision, Scenario, ScenarioFields } from '../../domain/capture.ts';
import type { CatalogQuery, Mutation, SendCatalog } from '../../ports/repository.ts';
import { failure } from '../../../../errors.js';
import { phraseKey } from '../../../rules/domain/index.js';
import { telegramPages } from '../../../../config/telegram.js';
import { readCatalogSnapshot, sendDirectory } from '../../../../db/catalog-directory.ts';

const scenarios = `
  SELECT p.id::text, p.version::text, p.name, p.collection_id::text AS "collectionId", p.min_priority AS "minPriority",
    (SELECT count(*)::int FROM chat_capture_settings c WHERE c.scenario_id=p.id) AS "usageCount"
  FROM capture_scenarios p`;

const orderedScenarios = scenarios + ' ORDER BY p.name, p.id::text';
const collections = 'SELECT id::text, name, version::text FROM rule_collections ORDER BY name, rule_collections.id';

export async function listCaptureScenarios(pool: Pool, { supportsPaging }: CatalogQuery = {}): Promise<Catalog> {
  const { rows: [catalog] } = await pool.query<Catalog>(`
    SELECT coalesce((SELECT json_agg(s) FROM (${orderedScenarios} LIMIT $1) s), '[]') AS scenarios,
      coalesce((SELECT json_agg(c) FROM (${collections} LIMIT $1) c), '[]') AS collections`,
  [supportsPaging ? telegramPages.maxSize + 1 : null]);
  if (!catalog) throw failure('UNAVAILABLE');
  if (supportsPaging && (catalog.scenarios.length > telegramPages.maxSize || catalog.collections.length > telegramPages.maxSize)) {
    throw failure('OUT_OF_RANGE');
  }
  return catalog;
}

export function streamCaptureScenarios(pool: Pool, send: SendCatalog) {
  return readCatalogSnapshot(pool, async db => {
    // An empty catalog is a successful response, not a prematurely closed stream.
    await send({ collections: [], scenarios: [] });
    await sendDirectory<Catalog['collections'][number]>(db, collections, rows => send({ collections: rows }));
    await sendDirectory<Scenario>(db, orderedScenarios, rows => send({ scenarios: rows }));
  });
}

async function staleRevision(db: PoolClient, id: string): Promise<never> {
  const result = await db.query('SELECT 1 FROM capture_scenarios WHERE id=$1', [id]);
  throw failure(result.rowCount ? 'ABORTED' : 'NOT_FOUND');
}

export async function saveScenario(db: PoolClient, input: ScenarioFields & Revision): Promise<Mutation<Scenario>> {
  const { id, version, name, collectionId, minPriority } = input;
  const values = [name, phraseKey(name), collectionId, minPriority];
  const result = id
    ? await db.query<{ id: string }>(`UPDATE capture_scenarios SET name=$1, name_key=$2, collection_id=$3, min_priority=$4,
        version=version+1 WHERE id=$5 AND version=$6 RETURNING id`, [...values, id, version])
    : await db.query<{ id: string }>(`INSERT INTO capture_scenarios (name, name_key, collection_id, min_priority)
        VALUES ($1,$2,$3,$4) RETURNING id`, values);
  const saved = result.rows[0];
  if (!saved) return staleRevision(db, id);
  const { rows: [scenario] } = await db.query<Scenario>(scenarios + ' WHERE p.id=$1', [saved.id]);
  if (!scenario) throw failure('UNAVAILABLE');
  if (!id) return { result: scenario, accounts: [] };
  const affected = await db.query<{ account: string }>(`UPDATE telegram_membership_snapshots
    SET capture_revision=nextval('capture_revision_seq')
    WHERE account IN (SELECT account FROM chat_capture_settings WHERE scenario_id=$1)
    RETURNING account`, [id]);
  return { result: scenario, accounts: affected.rows.map(row => row.account) };
}

export async function removeScenario(db: PoolClient, { id, version }: Revision): Promise<Mutation<Record<string, never>>> {
  try {
    const result = await db.query('DELETE FROM capture_scenarios WHERE id=$1 AND version=$2', [id, version]);
    if (!result.rowCount) return staleRevision(db, id);
    return { result: {}, accounts: [] };
  } catch (error) {
    if (error instanceof Error && 'code' in error && (error.code === '23503' || error.code === '23001') &&
        'constraint' in error && error.constraint === 'chat_capture_settings_scenario_id_fkey') {
      throw failure('FAILED_PRECONDITION');
    }
    throw error;
  }
}
