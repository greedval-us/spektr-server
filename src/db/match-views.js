import { isCaptureId } from './match-feed.js';

// Both sides contain only capture IDs. The reasons index and the viewer's primary
// key cover the count without reading message bodies or constructing feed items.
const countQuery = `
  SELECT count(*)::text AS count
  FROM (SELECT DISTINCT captured_message_id FROM message_matches) matched
  WHERE NOT EXISTS (
    SELECT FROM match_views v
    WHERE v.viewer = $1 AND v.captured_message_id = matched.captured_message_id
  )`;

export function createMatchViews(pool) {
  async function count(viewer) {
    const { rows: [result] } = await pool.query(countQuery, [viewer]);
    return result;
  }

  return {
    count,
    async mark(viewer, request) {
      const ids = request?.ids;
      if (!Array.isArray(ids) || ids.length > 100 || !ids.every(isCaptureId)) {
        throw Object.assign(new Error('Invalid match view IDs'), { code: 'INVALID_ARGUMENT' });
      }
      if (ids.length) {
        await pool.query(`
          INSERT INTO match_views (viewer, captured_message_id)
          SELECT $1, c.id FROM captured_messages c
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
