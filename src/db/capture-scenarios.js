import { failure } from '../errors.js';
import { phraseKey } from '../rules/index.js';

const scenarios = `
  SELECT p.id::text, p.version::text, p.name, p.collection_id::text AS "collectionId", p.min_priority AS "minPriority",
    (SELECT count(*)::int FROM chat_capture_settings c WHERE c.scenario_id=p.id) AS "usageCount"
  FROM capture_scenarios p`;

export async function listCaptureScenarios(pool) {
  const { rows: [catalog] } = await pool.query(`
    SELECT coalesce((SELECT json_agg(s ORDER BY s.name, s.id) FROM (${scenarios}) s), '[]') AS scenarios,
      coalesce((SELECT json_agg(json_build_object('id', id::text, 'name', name, 'version', version::text) ORDER BY name, id)
        FROM rule_collections), '[]') AS collections`);
  return catalog;
}

async function staleRevision(db, id) {
  const result = await db.query('SELECT 1 FROM capture_scenarios WHERE id=$1', [id]);
  throw failure(result.rowCount ? 'ABORTED' : 'NOT_FOUND');
}

export async function saveScenario(db, { id, version, name, collectionId, minPriority }) {
  const values = [name, phraseKey(name), collectionId, minPriority];
  const result = id
    ? await db.query(`UPDATE capture_scenarios SET name=$1, name_key=$2, collection_id=$3, min_priority=$4,
        version=version+1 WHERE id=$5 AND version=$6 RETURNING id`, [...values, id, version])
    : await db.query(`INSERT INTO capture_scenarios (name, name_key, collection_id, min_priority)
        VALUES ($1,$2,$3,$4) RETURNING id`, values);
  if (!result.rowCount) return staleRevision(db, id);
  const scenario = (await db.query(scenarios + ' WHERE p.id=$1', [result.rows[0].id])).rows[0];
  if (!id) return { result: scenario, accounts: [] };
  const affected = await db.query(`UPDATE telegram_membership_snapshots
    SET capture_revision=nextval('capture_revision_seq')
    WHERE account IN (SELECT account FROM chat_capture_settings WHERE scenario_id=$1)
    RETURNING account`, [id]);
  return { result: scenario, accounts: affected.rows.map(row => row.account) };
}

export async function removeScenario(db, { id, version }) {
  try {
    const result = await db.query('DELETE FROM capture_scenarios WHERE id=$1 AND version=$2', [id, version]);
    if (!result.rowCount) return staleRevision(db, id);
    return { result: {}, accounts: [] };
  } catch (error) {
    if (['23503', '23001'].includes(error.code) && error.constraint === 'chat_capture_settings_scenario_id_fkey') {
      throw failure('FAILED_PRECONDITION');
    }
    throw error;
  }
}
