export async function loadStoredRules(pool) {
  const { rows } = await pool.query(`
    SELECT rules.kind, rules.value, rules.priority
    FROM (
      SELECT EXISTS (SELECT 1 FROM monitored_phrases)
          OR EXISTS (SELECT 1 FROM monitored_telegram_users) AS has_rules
    ) AS stored
    LEFT JOIN (
      SELECT 'phrase' AS kind, phrase AS value, priority, id AS sort_id
      FROM monitored_phrases
      WHERE enabled
      UNION ALL
      SELECT 'sender', user_id::text, priority, user_id
      FROM monitored_telegram_users
      WHERE enabled
    ) AS rules ON true
    WHERE stored.has_rules
    ORDER BY rules.kind COLLATE "C", rules.sort_id
  `);

  if (rows.length === 0) return null;
  // A populated ruleset with all rows disabled yields one empty row from the left join.
  return rows[0].kind === null ? [] : rows;
}
