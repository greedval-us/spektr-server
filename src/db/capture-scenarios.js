import { phraseKey } from '../rules/index.js';
import { lockMembershipPublication } from './memberships.js';
import { transaction } from './pool.js';

function failure(code) {
  return Object.assign(new Error(code), { code });
}

const scenarios = `
  SELECT p.id::text, p.name, p.collection_id::text AS "collectionId", p.min_priority AS "minPriority",
    (SELECT count(*)::int FROM chat_capture_settings c WHERE c.scenario_id=p.id) AS "usageCount"
  FROM capture_scenarios p`;

export async function listCaptureScenarios(pool) {
  const { rows: [catalog] } = await pool.query(`
    SELECT coalesce((SELECT json_agg(s ORDER BY s.name, s.id) FROM (${scenarios}) s), '[]') AS scenarios,
      coalesce((SELECT json_agg(json_build_object('id', id::text, 'name', name) ORDER BY name, id)
        FROM rule_collections), '[]') AS collections`);
  return catalog;
}

export async function loadCapturePolicies(db) {
  const { rows } = await db.query(`
    SELECT c.account, c.telegram_user_id AS "userId", c.chat_id AS "chatId", c.paused,
      p.collection_id AS "collectionId", p.min_priority AS "minPriority"
    FROM chat_capture_settings c JOIN telegram_membership_snapshots s USING (account, telegram_user_id)
    LEFT JOIN capture_scenarios p ON p.id=c.scenario_id`);
  return rows;
}

export async function saveScenario(db, { id, name, collectionId, minPriority }) {
  const values = [name, phraseKey(name), collectionId, minPriority];
  const result = id
    ? await db.query(`UPDATE capture_scenarios SET name=$1, name_key=$2, collection_id=$3, min_priority=$4
        WHERE id=$5 RETURNING id`, [...values, id])
    : await db.query(`INSERT INTO capture_scenarios (name, name_key, collection_id, min_priority)
        VALUES ($1,$2,$3,$4) RETURNING id`, values);
  if (!result.rowCount) throw failure('NOT_FOUND');
  return (await db.query(scenarios + ' WHERE p.id=$1', [result.rows[0].id])).rows[0];
}

export async function removeScenario(db, { id }) {
  const result = await db.query('DELETE FROM capture_scenarios WHERE id=$1', [id]);
  if (!result.rowCount) throw failure('NOT_FOUND');
  return {};
}

export async function assignCapture(db, { accountName, userId, chatIds, paused, scenarioId }) {
  await lockMembershipPublication(db, accountName);
  const snapshot = await db.query(`SELECT 1 FROM telegram_membership_snapshots
    WHERE account=$1 AND telegram_user_id=$2 FOR UPDATE`, [accountName, userId]);
  if (!snapshot.rowCount) throw failure('ABORTED');
  const selected = await db.query(`SELECT m.chat_id, c.paused, c.scenario_id FROM telegram_memberships m
    LEFT JOIN chat_capture_settings c ON c.account=m.account AND c.chat_id=m.chat_id AND c.telegram_user_id=$3
    WHERE m.account=$1 AND m.chat_id=ANY($2::bigint[]) ORDER BY m.chat_id FOR KEY SHARE OF m`, [accountName, chatIds, userId]);
  if (selected.rowCount !== chatIds.length) throw failure('NOT_FOUND');
  const settings = selected.rows.map(row => ({
    chat_id: row.chat_id, paused: paused ?? row.paused ?? false, scenario_id: (scenarioId ?? row.scenario_id) || null,
  })).filter(row => row.paused || row.scenario_id);
  await db.query('DELETE FROM chat_capture_settings WHERE account=$1 AND chat_id=ANY($2::bigint[])', [accountName, chatIds]);
  if (settings.length) {
    await db.query(`INSERT INTO chat_capture_settings (account, chat_id, telegram_user_id, paused, scenario_id)
      SELECT $1, chat_id, $2, paused, scenario_id FROM jsonb_to_recordset($3::jsonb)
        AS selected(chat_id bigint, paused boolean, scenario_id bigint)`, [accountName, userId, JSON.stringify(settings)]);
  }
  return {};
}

export async function changeCapture(pool, operation, input) {
  try {
    return await transaction(pool, async db => {
      const result = await operation(db, input);
      return { result, policies: await loadCapturePolicies(db) };
    });
  } catch (error) {
    if (error.code === '23505') throw failure('ALREADY_EXISTS');
    if (error.code === '23503') throw failure(operation === removeScenario ? 'FAILED_PRECONDITION' : 'NOT_FOUND');
    throw error;
  }
}
