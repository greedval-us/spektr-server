// @ts-check
/** @import { Checkpoint } from './feed-rows.ts' */
/** @import { MatchViewRequest } from '../../../../../.cache/grpc/spektr/v1/MatchViewRequest.js' */
import { matchFeedConfig } from '../../../../config/database.js';
import { maxMatchViewIds } from '../../../../config/telegram.js';
import { failure } from '../../../../errors.js';
import { isPositiveId } from '../../../../validation.js';

/** @param {MatchViewRequest} request */
function viewIds(request) {
  const ids = request?.ids;
  if (!Array.isArray(ids) || ids.length > maxMatchViewIds || !ids.every(isPositiveId)) {
    throw failure('INVALID_ARGUMENT', 'Invalid match view IDs');
  }
  return ids;
}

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

/** @param {import('pg').Pool} pool */
export function createMatchViews(pool) {
  /** @type {Map<string, Checkpoint>} */
  const checkpoints = new Map();

  /** @param {string} viewer @param {Checkpoint | undefined} previous */
  async function read(viewer, previous) {
    /** @type {{rows: (Checkpoint & {count:string})[]}} */
    const { rows: [result] } = await pool.query(countQuery, [
      viewer, previous?.revision, previous?.marks, previous?.last_id, previous?.count,
    ]);
    if (!result) throw failure('INTERNAL');
    checkpoints.delete(viewer);
    checkpoints.set(viewer, result);
    if (checkpoints.size > matchFeedConfig.maxCachedViewers) {
      const oldest = checkpoints.keys().next();
      if (!oldest.done) checkpoints.delete(oldest.value);
    }
    return { count: result.count };
  }

  return {
    /** @param {string} viewer */
    count: viewer => read(viewer, checkpoints.get(viewer)),
    /** @param {string} viewer @param {MatchViewRequest} request */
    async unmark(viewer, request) {
      const ids = viewIds(request);
      if (ids.length) {
        // The views_changed trigger invalidates cached counts across server processes.
        await pool.query('DELETE FROM match_views WHERE viewer = $1 AND captured_message_id = ANY($2::bigint[])',
          [viewer, ids]);
      }
      return read(viewer, checkpoints.get(viewer));
    },
    /** @param {string} viewer @param {MatchViewRequest} request */
    async mark(viewer, request) {
      const ids = viewIds(request);
      let previous = checkpoints.get(viewer);
      if (ids.length) {
        /** @type {{rows: {captured_message_id:string}[]}} */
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
          const through = BigInt(previous.last_id);
          const marked = rows.filter(row => BigInt(row.captured_message_id) <= through);
          previous = { ...previous, marks: BigInt(previous.marks) + 1n, count: BigInt(previous.count) - BigInt(marked.length) };
        }
      }
      // A separate snapshot sees this commit and any concurrent successful marks.
      return read(viewer, previous);
    },
  };
}
