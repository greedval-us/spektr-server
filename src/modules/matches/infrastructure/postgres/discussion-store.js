// @ts-check
/** @typedef {{cursor:number, started_at:Date, rotation_offset:number, recent_floor:number, recent_top:number, recent_before:number, recent_gaps: import('../../ports/history.ts').Gap[]}} CursorRow */
import { commitCursor } from './cursor-commit.ts';
import { discussionHints } from './discussion-hints.ts';
import { failure } from '../../../../errors.js';

/** @param {import('pg').Pool} pool @returns {import('../../ports/history.ts').DiscussionStore} */
export function createDiscussionStore(pool) {
  const fields = 'cursor, started_at, rotation_offset, recent_floor, recent_top, recent_before, recent_gaps';
  return {
    ...discussionHints(pool),
    async open({ userId, channelId, groupId }, startedAt) {
      const key = [userId, channelId, groupId];
      /** @type {{rows: CursorRow[]}} */
      const existing = await pool.query(`
        SELECT ${fields} FROM telegram_discussion_cursors
        WHERE telegram_user_id = $1 AND channel_id = $2 AND group_id = $3`, key);
      let state = existing.rows[0];
      if (!state) {
        // A competing discovery may already have opened or advanced this cursor.
        /** @type {{rows: CursorRow[]}} */
        const { rows } = await pool.query(`
          INSERT INTO telegram_discussion_cursors AS current (telegram_user_id, channel_id, group_id, started_at)
          VALUES ($1, $2, $3, coalesce(to_timestamp($4), now()))
          ON CONFLICT (telegram_user_id, channel_id, group_id) DO UPDATE SET cursor = current.cursor
          RETURNING ${fields}`, [...key, startedAt ?? null]);
        state = rows[0];
      }
      if (!state) throw failure('INTERNAL');
      return { ...(state.recent_top && { recent: {floor: state.recent_floor, top: state.recent_top, before: state.recent_before,
        ...(state.recent_gaps.length && {gaps:state.recent_gaps})} }),
        cursor: state.cursor, startedAt: Math.floor(state.started_at.getTime() / 1000), offsetId: state.rotation_offset };
    },
    async saveRecent({ userId, channelId, groupId }, { floor, top, before, gaps }, expected) {
      const result = await pool.query(`UPDATE telegram_discussion_cursors
        SET recent_floor=$4, recent_top=$5, recent_before=$6, recent_gaps=$7
        WHERE telegram_user_id=$1 AND channel_id=$2 AND group_id=$3
          AND recent_floor <= $4 AND recent_top <= $5
          AND (recent_top < $5 OR recent_floor < $4 OR $6 = 0 OR recent_before > $6)
          AND ($8::boolean OR (recent_floor=$9 AND recent_top=$10 AND recent_before=$11 AND recent_gaps=$12))`,
      [userId, channelId, groupId, floor, top, before, JSON.stringify(gaps ?? []), expected === undefined,
        expected?.floor ?? 0, expected?.top ?? 0, expected?.before ?? 0, JSON.stringify(expected?.gaps ?? [])]);
      if (expected !== undefined && !result.rowCount) throw Error('Stale recent interval');
    },
    advance({ userId, channelId, groupId, cursor }, expected) {
      return commitCursor(pool,'discussion',[userId,channelId,groupId],cursor,expected);
    },
    async threadPosition({ userId, channelId, groupId }) {
      /** @type {{ rows: {last_thread_id: number | null}[] }} */
      const result = await pool.query(`SELECT last_thread_id FROM telegram_discussion_cursors
        WHERE telegram_user_id=$1 AND channel_id=$2 AND group_id=$3`, [userId, channelId, groupId]);
      return Number(result.rows[0]?.last_thread_id ?? 0);
    },
    async saveThreadPosition({ userId, channelId, groupId, postId }) {
      await pool.query(`UPDATE telegram_discussion_cursors SET last_thread_id=$4
        WHERE telegram_user_id=$1 AND channel_id=$2 AND group_id=$3`, [userId, channelId, groupId, postId]);
    },
    async setRotation({ userId, channelId, groupId, offsetId }) {
      await pool.query(`UPDATE telegram_discussion_cursors SET rotation_offset = $4
        WHERE telegram_user_id = $1 AND channel_id = $2 AND group_id = $3`, [userId, channelId, groupId, offsetId]);
    },
    async threadCursors({ userId, channelId, groupId, postIds }) {
      if (!postIds.length) return new Map();
      /** @type {{rows: {post_id:number, cursor:number}[]}} */
      const { rows } = await pool.query(`SELECT post_id, cursor FROM telegram_discussion_threads
        WHERE telegram_user_id = $1 AND channel_id = $2 AND group_id = $3 AND post_id = ANY($4::integer[])`,
      [userId, channelId, groupId, postIds]);
      return new Map(rows.map(row => [row.post_id, row.cursor]));
    },
    advanceThread({ userId, channelId, groupId, postId, cursor }, expected) {
      return commitCursor(pool,'thread',[userId,channelId,groupId,postId],cursor,expected);
    },
  };
}
