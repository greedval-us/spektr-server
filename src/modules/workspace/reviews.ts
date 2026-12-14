import type { Pool } from 'pg';
import type { ReviewInput } from '../../../.cache/grpc/spektr/v1/ReviewInput.js';
import { statuses } from '../matches/domain/review.ts';
import { positiveId } from '../../request-validation.js';
import { failure } from '../../errors.js';

export class Reviews {
  #pool: Pool;
  constructor(pool: Pool) { this.#pool = pool; }

  async save(viewer: string, input: ReviewInput) {
    const { id, status = '', favorite = false, tag = '', note = '', revision } = input;
    positiveId(id);
    if (revision !== '0') positiveId(revision);
    if (!statuses.has(status) || tag.length > 80 || note.length > 2000 || (tag + note).includes('\0')) throw failure('INVALID_ARGUMENT');
    const result = await this.#pool.query(`INSERT INTO match_reviews AS r(viewer,capture_id,status,favorite,tag,note)
      SELECT $1,id,$3,$4,$5,$6 FROM visible_captured_messages WHERE id=$2 AND
        ($7::bigint=0 OR EXISTS(SELECT FROM match_reviews WHERE capture_id=$2 AND viewer=$1 AND revision=$7))
      ON CONFLICT(viewer,capture_id) DO UPDATE SET status=excluded.status,favorite=excluded.favorite,
        tag=excluded.tag,note=excluded.note,revision=r.revision+1 WHERE r.revision=$7`,
    [viewer, id, status, favorite, tag.trim(), note, revision]);
    if (!result.rowCount) throw failure('ABORTED');
    return {};
  }
}
