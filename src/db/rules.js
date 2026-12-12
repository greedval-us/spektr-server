export async function readRuleRevision(pool) {
  const { rows } = await pool.query('SELECT revision FROM rule_catalog_state');
  return rows[0]?.revision ?? null;
}

export async function loadStoredRules(pool) {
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
  // An initialized catalog with zero enabled rules yields one empty row.
  return rows[0].kind === null ? [] : rows;
}
