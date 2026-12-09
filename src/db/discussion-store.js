export function createDiscussionStore(pool) {
  const fields = 'cursor, started_at';
  return {
    async open({ userId, channelId, groupId }, startedAt) {
      const key = [userId, channelId, groupId];
      const existing = await pool.query(`
        SELECT ${fields} FROM telegram_discussion_cursors
        WHERE telegram_user_id = $1 AND channel_id = $2 AND group_id = $3`, key);
      let state = existing.rows[0];
      if (!state) {
        // A competing discovery may already have opened or advanced this cursor.
        const { rows } = await pool.query(`
          INSERT INTO telegram_discussion_cursors AS current (telegram_user_id, channel_id, group_id, started_at)
          VALUES ($1, $2, $3, coalesce(to_timestamp($4), now()))
          ON CONFLICT (telegram_user_id, channel_id, group_id) DO UPDATE SET cursor = current.cursor
          RETURNING ${fields}`, [...key, startedAt ?? null]);
        state = rows[0];
      }
      return { cursor: state.cursor, startedAt: Math.floor(state.started_at.getTime() / 1000) };
    },
    async advance({ userId, channelId, groupId, cursor }) {
      await pool.query(`
        INSERT INTO telegram_discussion_cursors AS current (telegram_user_id, channel_id, group_id, cursor)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (telegram_user_id, channel_id, group_id) DO UPDATE SET cursor = excluded.cursor
        WHERE current.cursor < excluded.cursor`, [userId, channelId, groupId, cursor]);
    },
    async rotation({ userId, channelId, groupId }) {
      const { rows } = await pool.query(`SELECT rotation_offset FROM telegram_discussion_cursors
        WHERE telegram_user_id = $1 AND channel_id = $2 AND group_id = $3`, [userId, channelId, groupId]);
      return rows[0].rotation_offset;
    },
    async setRotation({ userId, channelId, groupId, offsetId }) {
      await pool.query(`UPDATE telegram_discussion_cursors SET rotation_offset = $4
        WHERE telegram_user_id = $1 AND channel_id = $2 AND group_id = $3`, [userId, channelId, groupId, offsetId]);
    },
    async threadCursor({ userId, channelId, groupId, postId }) {
      const { rows } = await pool.query(`SELECT cursor FROM telegram_discussion_threads
        WHERE telegram_user_id = $1 AND channel_id = $2 AND group_id = $3 AND post_id = $4`,
      [userId, channelId, groupId, postId]);
      return rows[0]?.cursor ?? 0;
    },
    async advanceThread({ userId, channelId, groupId, postId, cursor }) {
      await pool.query(`INSERT INTO telegram_discussion_threads AS current (telegram_user_id, channel_id, group_id, post_id, cursor)
        VALUES ($1, $2, $3, $4, $5) ON CONFLICT (telegram_user_id, channel_id, group_id, post_id)
        DO UPDATE SET cursor = excluded.cursor WHERE current.cursor < excluded.cursor`,
      [userId, channelId, groupId, postId, cursor]);
    },
  };
}
