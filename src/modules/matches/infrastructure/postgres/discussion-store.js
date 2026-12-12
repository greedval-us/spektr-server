export function createDiscussionStore(pool) {
  const fields = 'cursor, started_at, rotation_offset';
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
      return { cursor: state.cursor, startedAt: Math.floor(state.started_at.getTime() / 1000), offsetId: state.rotation_offset };
    },
    async advance({ userId, channelId, groupId, cursor }) {
      await pool.query(`
        INSERT INTO telegram_discussion_cursors AS current (telegram_user_id, channel_id, group_id, cursor)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (telegram_user_id, channel_id, group_id) DO UPDATE SET cursor = excluded.cursor
        WHERE current.cursor < excluded.cursor`, [userId, channelId, groupId, cursor]);
    },
    async setRotation({ userId, channelId, groupId, offsetId }) {
      await pool.query(`UPDATE telegram_discussion_cursors SET rotation_offset = $4
        WHERE telegram_user_id = $1 AND channel_id = $2 AND group_id = $3`, [userId, channelId, groupId, offsetId]);
    },
    async threadCursors({ userId, channelId, groupId, postIds }) {
      if (!postIds.length) return new Map();
      const { rows } = await pool.query(`SELECT post_id, cursor FROM telegram_discussion_threads
        WHERE telegram_user_id = $1 AND channel_id = $2 AND group_id = $3 AND post_id = ANY($4::integer[])`,
      [userId, channelId, groupId, postIds]);
      return new Map(rows.map(row => [row.post_id, row.cursor]));
    },
    async advanceThread({ userId, channelId, groupId, postId, cursor }) {
      await pool.query(`INSERT INTO telegram_discussion_threads AS current (telegram_user_id, channel_id, group_id, post_id, cursor)
        VALUES ($1, $2, $3, $4, $5) ON CONFLICT (telegram_user_id, channel_id, group_id, post_id)
        DO UPDATE SET cursor = excluded.cursor WHERE current.cursor < excluded.cursor`,
      [userId, channelId, groupId, postId, cursor]);
    },
  };
}
