export function createUnreadWaitStore(pool) {
  return {
    async restrictions(userId) {
      const { rows } = await pool.query(`SELECT method, reason FROM telegram_account_restrictions
        WHERE telegram_user_id = $1`, [userId]);
      return rows;
    },
    async restrict(userId, method, reason) {
      await pool.query(`INSERT INTO telegram_account_restrictions (telegram_user_id, method, reason) VALUES ($1, $2, $3)
        ON CONFLICT (telegram_user_id, method) DO UPDATE SET reason = EXCLUDED.reason, detected_at = now()
        WHERE telegram_account_restrictions.reason = 'PEER_FLOOD' AND EXCLUDED.reason = 'FROZEN_METHOD_INVALID'`,
      [userId, method, reason]);
    },
    async remaining(userId) {
      const { rows } = await pool.query(`
        SELECT greatest(0, ceil(extract(epoch FROM blocked_until - clock_timestamp()) * 1000)) AS ms
        FROM telegram_unread_waits WHERE telegram_user_id = $1`, [userId]);
      return Number(rows[0]?.ms ?? 0);
    },
    async postpone(userId, seconds) {
      const { rows } = await pool.query(`
        INSERT INTO telegram_unread_waits (telegram_user_id, blocked_until)
        VALUES ($1, clock_timestamp() + $2 * interval '1 second')
        ON CONFLICT (telegram_user_id) DO UPDATE
        SET blocked_until = greatest(telegram_unread_waits.blocked_until, excluded.blocked_until)
        RETURNING blocked_until, ceil(extract(epoch FROM blocked_until - clock_timestamp()) * 1000) AS ms`, [userId, seconds]);
      return { retryAt: rows[0].blocked_until.toISOString(), remainingMs: Number(rows[0].ms) };
    },
  };
}
