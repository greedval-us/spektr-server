import { replyAccess } from '../../db/reply-access.ts';

function queueFor(scope: 'all' | 'source') {
  return `${replyAccess(scope)}, reply_queue AS (
  SELECT q.*, r.member, CASE
    WHEN r.access='archived' THEN 'archived'
    WHEN q.retry_at IS NULL AND NOT q.review_pending THEN 'exhausted'
    ELSE r.access END AS queue_state
  FROM telegram_deferred_replies q JOIN reply_access r USING(telegram_user_id, chat_id)
)`;
}

export const replyQueue = queueFor('all');
// The diagnostics drawer only needs one chat. Reuse the identity parameters of the outer query.
export const sourceReplyQueue = queueFor('source');
