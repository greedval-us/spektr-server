// @ts-check
// Called under the snapshot publication lock. Unlike an imported reference,
// a needs_invite row has an exact peer ID and can only be covered by this scan.
/** @param {import('pg').PoolClient} client @param {string} accountName @param {string} userId */
export async function coverLinklessTargets(client, accountName, userId) {
  /** @type {import('pg').QueryResult<{id: string, chat_id: string}>} */
  const { rows } = await client.query(`
    SELECT t.id, t.chat_id FROM telegram_join_targets t
    JOIN telegram_memberships m ON m.chat_id = t.chat_id AND m.account = $1
    WHERE t.status = 'needs_invite' AND t.account IS NULL`, [accountName]);
  if (!rows.length) return;

  // An existing registration must retain its participation settings. A race
  // on either unique key is resolved by checking both keys in the next query.
  await client.query(`
    INSERT INTO telegram_accounts (account, telegram_user_id, accepts_joins)
    SELECT account, telegram_user_id, true FROM telegram_membership_snapshots
    WHERE account = $1 AND telegram_user_id = $2 FOR KEY SHARE
    ON CONFLICT DO NOTHING`, [accountName, userId]);

  // Take locks in the same order as chat transfers. Recheck the exact target
  // state after waiting for another publisher, a removal or a resolved invite.
  await client.query(`
    WITH confirmed AS (
      SELECT t.id, s.synced_at
      FROM unnest($3::bigint[], $4::bigint[]) AS expected(id, chat_id)
      JOIN telegram_join_targets t ON t.id = expected.id AND t.chat_id = expected.chat_id
      JOIN telegram_memberships m ON m.chat_id = t.chat_id AND m.account = $1
      JOIN telegram_membership_snapshots s ON s.account = m.account AND s.telegram_user_id = $2
      JOIN telegram_accounts a ON a.account = s.account AND a.telegram_user_id = s.telegram_user_id
      WHERE t.status = 'needs_invite' AND t.account IS NULL
      ORDER BY t.id FOR UPDATE OF t
    )
    UPDATE telegram_join_targets t SET account = $1, status = 'already_member',
      join_failures = 0, recheck_membership = false, membership_observed_at = c.synced_at
    FROM confirmed c WHERE t.id = c.id`,
  [accountName, userId, rows.map(row => row.id), rows.map(row => row.chat_id)]);
}
