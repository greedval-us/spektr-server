export async function offlineCoverageUnknown(client, offlineNames, chatId) {
  if (!offlineNames.length) return false;
  const { rows } = await client.query(`
    SELECT EXISTS (
      SELECT 1 FROM unnest($1::text[]) saved(account)
      LEFT JOIN telegram_membership_snapshots s ON s.account = saved.account
      WHERE s.account IS NULL OR EXISTS (
        SELECT 1 FROM telegram_accounts a
        WHERE (a.account = saved.account AND a.telegram_user_id <> s.telegram_user_id)
           OR (a.telegram_user_id = s.telegram_user_id AND a.account <> saved.account)
      ) OR ($2::boolean AND EXISTS (
        SELECT 1 FROM telegram_memberships m WHERE m.account = saved.account
      )) OR ($2::boolean AND EXISTS (
        SELECT 1 FROM telegram_join_targets t WHERE t.account = saved.account
          AND t.status IN ('joined', 'already_member')
          AND (s.scan_started_at IS NULL OR s.scan_started_at <= coalesce(t.membership_observed_at, t.created_at))
      ))
    ) AS unknown`, [offlineNames, !chatId]);
  return rows[0].unknown;
}

export async function mayInspect(client, { accountName, userId }) {
  const { rows } = await client.query(`
    SELECT NOT EXISTS (
      SELECT 1 FROM telegram_accounts
      WHERE (account = $1 OR telegram_user_id = $2) AND (
        account <> $1 OR telegram_user_id <> $2 OR join_blocked_until > now() OR join_capacity_reached
      )
    ) AS allowed`, [accountName, userId]);
  return rows[0].allowed;
}

export async function noteInspectionLimit(client, { accountName, userId }, error) {
  const atCapacity = error.accountAtCapacity === true;
  const seconds = Number.isSafeInteger(error.retryAfterSeconds) && error.retryAfterSeconds > 0
    ? error.retryAfterSeconds : atCapacity ? null : 60;
  // The row may not exist for a newly connected session. Set the initial
  // block on insertion, then merge with a concurrent registration by user ID.
  const inserted = await client.query(`
    INSERT INTO telegram_accounts
      (account, telegram_user_id, accepts_joins, join_capacity_reached, join_blocked_until)
    VALUES ($1, $2, NOT $3::boolean, $3, now() + $4 * interval '1 second')
    ON CONFLICT DO NOTHING`, [accountName, userId, atCapacity, seconds]);
  if (!inserted.rowCount) {
    await client.query(`
      UPDATE telegram_accounts SET
        accepts_joins = accepts_joins AND NOT $2::boolean,
        join_capacity_reached = join_capacity_reached OR $2,
        join_blocked_until = greatest(join_blocked_until, now() + $3 * interval '1 second')
      WHERE telegram_user_id = $1`, [userId, atCapacity, seconds]);
  }
}
