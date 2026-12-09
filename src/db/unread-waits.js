export function createUnreadWaitStore(pool) {
  return {
    async remaining(userId) {
      const { rows } = await pool.query(`
        SELECT greatest(0, ceil(extract(epoch FROM blocked_until - clock_timestamp()) * 1000)) AS ms
        FROM telegram_unread_waits WHERE telegram_user_id = $1`, [userId]);
      return Number(rows[0]?.ms ?? 0);
    },
    async postpone(userId, seconds) {
      await pool.query(`
        INSERT INTO telegram_unread_waits (telegram_user_id, blocked_until)
        VALUES ($1, clock_timestamp() + $2 * interval '1 second')
        ON CONFLICT (telegram_user_id) DO UPDATE
        SET blocked_until = greatest(telegram_unread_waits.blocked_until, excluded.blocked_until)`, [userId, seconds]);
    },
  };
}
