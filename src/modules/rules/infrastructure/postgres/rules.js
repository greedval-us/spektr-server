// @ts-check
/** @import { Rule } from '../../domain/rule.ts' */

/** @param {import('pg').Pool | import('pg').PoolClient} pool @returns {Promise<string | null>} */
export async function readRuleRevision(pool) {
  /** @type {{rows: {revision:string}[]}} */
  const { rows } = await pool.query('SELECT revision FROM rule_catalog_state');
  return rows[0]?.revision ?? null;
}

// The LEFT JOIN emits a single placeholder for an initialized catalog with no enabled rules.
/** @param {(Rule | {kind:null})[]} rows @returns {rows is Rule[]} */
function containsRules(rows) {
  return rows[0]?.kind != null;
}

/** @param {import('pg').Pool} pool @returns {Promise<Rule[] | null>} */
export async function loadStoredRules(pool) {
  /** @type {{rows: (Rule | {kind:null})[]}} */
  const { rows } = await pool.query(`
    SELECT rules.kind, rules.value, rules.priority, rules.id AS "ruleId", rules.comment,
           rules.collection_id AS "collectionId", collections.name AS "collectionName"
    FROM (
      SELECT EXISTS (SELECT 1 FROM rule_catalog_state) AS has_rules
    ) AS stored
    LEFT JOIN (
      SELECT 'phrase' AS kind, phrase AS value, priority, id, comment, collection_id
      FROM monitored_phrases
      WHERE enabled
      UNION ALL
      SELECT 'sender', user_id::text, priority, user_id, comment, collection_id
      FROM monitored_telegram_users
      WHERE enabled
    ) AS rules ON true
    LEFT JOIN rule_collections AS collections ON collections.id = rules.collection_id
    WHERE stored.has_rules
    ORDER BY rules.kind COLLATE "C", rules.id
  `);

  if (rows.length === 0) return null;
  return containsRules(rows) ? rows : [];
}
