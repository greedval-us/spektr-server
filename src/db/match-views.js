import { maxMatchViewIds } from '../config/telegram.js';
import { failure } from '../errors.js';
import { isPositiveId } from '../validation.js';

const countQuery = `
  SELECT count(*)::text AS count
  FROM visible_captured_messages c
  WHERE EXISTS (SELECT FROM message_matches r WHERE r.captured_message_id = c.id)
    AND NOT EXISTS (SELECT FROM match_views v WHERE v.viewer = $1 AND v.captured_message_id = c.id)`;

export function createMatchViews(pool) {
  async function count(viewer) {
    const { rows: [result] } = await pool.query(countQuery, [viewer]);
    return result;
  }

  return {
    count,
    async mark(viewer, request) {
      const ids = request?.ids;
      if (!Array.isArray(ids) || ids.length > maxMatchViewIds || !ids.every(isPositiveId)) {
        throw failure('INVALID_ARGUMENT', 'Invalid match view IDs');
      }
      if (ids.length) {
        await pool.query(`
          INSERT INTO match_views (viewer, captured_message_id)
          SELECT $1, c.id FROM visible_captured_messages c
          WHERE c.id = ANY($2::bigint[])
            AND EXISTS (SELECT FROM message_matches r WHERE r.captured_message_id = c.id)
          ORDER BY c.id FOR KEY SHARE OF c
          ON CONFLICT (viewer, captured_message_id) DO NOTHING`, [viewer, ids]);
      }
      // A separate snapshot sees this commit and any concurrent successful marks.
      return count(viewer);
    },
  };
}
