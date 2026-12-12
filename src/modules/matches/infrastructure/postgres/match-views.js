import { matchFeedConfig } from '../../../../config/database.js';
import { maxMatchViewIds } from '../../../../config/telegram.js';
import { failure } from '../../../../errors.js';
import { isPositiveId } from '../../../../validation.js';

// Read both versions and the unseen suffix from one PostgreSQL snapshot. Even
// an older response racing a newer one can only seed a version-checked count.
const countQuery = `
  WITH state AS (
    SELECT feed.revision, feed.last_id, coalesce(reader.revision, 0) AS marks
    FROM match_count_revisions feed LEFT JOIN match_count_revisions reader ON reader.viewer = $1
    WHERE feed.viewer = ''
  ), checkpoint AS (
    SELECT *, CASE WHEN revision = $2 AND marks = $3 THEN $4::bigint ELSE 0 END AS through FROM state
  )
  SELECT revision, last_id, marks,
    (CASE WHEN through > 0 THEN $5::bigint ELSE 0 END +
     CASE WHEN last_id = through THEN 0 ELSE (
       SELECT count(*) FROM visible_captured_messages c
       WHERE c.id > through AND c.id <= last_id
         AND EXISTS (SELECT FROM message_matches r WHERE r.captured_message_id = c.id)
         AND NOT EXISTS (SELECT FROM match_views v WHERE v.viewer = $1 AND v.captured_message_id = c.id)
     ) END)::text AS count
  FROM checkpoint`;

export function createMatchViews(pool) {
  const checkpoints = new Map();

  async function read(viewer, previous) {
    const { rows: [result] } = await pool.query(countQuery, [
      viewer, previous?.revision, previous?.marks, previous?.last_id, previous?.count,
    ]);
    checkpoints.delete(viewer);
    checkpoints.set(viewer, result);
    if (checkpoints.size > matchFeedConfig.maxCachedViewers) checkpoints.delete(checkpoints.keys().next().value);
    return { count: result.count };
  }

  return {
    count: viewer => read(viewer, checkpoints.get(viewer)),
    async mark(viewer, request) {
      const ids = request?.ids;
      if (!Array.isArray(ids) || ids.length > maxMatchViewIds || !ids.every(isPositiveId)) {
        throw failure('INVALID_ARGUMENT', 'Invalid match view IDs');
      }
      let previous = checkpoints.get(viewer);
      if (ids.length) {
        const { rows } = await pool.query(`
          INSERT INTO match_views (viewer, captured_message_id)
          SELECT $1, c.id FROM visible_captured_messages c
          WHERE c.id = ANY($2::bigint[])
            AND EXISTS (SELECT FROM message_matches r WHERE r.captured_message_id = c.id)
          ORDER BY c.id FOR KEY SHARE OF c
          ON CONFLICT (viewer, captured_message_id) DO NOTHING
          RETURNING captured_message_id`, [viewer, ids]);
        if (previous && rows.length) {
          // Only subtract newly marked IDs in the cached prefix. A concurrent
          // mark advances the reader revision again and forces a fresh count.
          const marked = rows.filter(row => BigInt(row.captured_message_id) <= BigInt(previous.last_id));
          previous = { ...previous, marks: BigInt(previous.marks) + 1n, count: BigInt(previous.count) - BigInt(marked.length) };
        }
      }
      // A separate snapshot sees this commit and any concurrent successful marks.
      return read(viewer, previous);
    },
  };
}
