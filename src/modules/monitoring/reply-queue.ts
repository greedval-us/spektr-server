import { replyAccess } from '../../db/reply-access.ts';

function queueFor(scope: 'all' | 'source') {
  return `${replyAccess(scope)}, reply_queue AS (
  SELECT q.*, r.member, r.membership_missing, CASE
    WHEN r.access='archived' THEN 'archived'
    WHEN q.archive_state IS NOT NULL THEN q.archive_state
    WHEN r.access<>'active' THEN r.access
    WHEN q.review_after IS NOT NULL AND r.member THEN 'review_wait'
    WHEN q.retry_at IS NULL AND NOT q.review_pending AND NOT r.member THEN 'unavailable'
    WHEN q.retry_at IS NULL AND NOT q.review_pending THEN 'exhausted'
    ELSE r.access END AS queue_state
  FROM telegram_reply_schedule q JOIN reply_access r USING(telegram_user_id, chat_id)
)`;
}

// Subtotals are shared by the source page and the global dashboard.
export const replySubtotals = `
  count(*) FILTER (WHERE queue_state='review_wait')::int AS "reviewWaitReplies",
  count(*) FILTER (WHERE queue_state='archived_protected')::int AS "protectedReplies",
  count(*) FILTER (WHERE queue_state='archived_before_join')::int AS "beforeJoinReplies",
  count(*) FILTER (WHERE queue_state='archived')::int AS "archivedReplies",
  count(*) FILTER (WHERE queue_state='exhausted')::int AS "exhaustedReplies",
  count(*) FILTER (WHERE queue_state='active' AND scheduled_at<=now())::int AS "overdueReplies",
  count(DISTINCT (telegram_user_id,chat_id,dependency_id))
    FILTER (WHERE dependency_id IS NOT NULL AND queue_state<>'archived')::int AS "missingRoots",
  count(dependency_id) FILTER (WHERE queue_state<>'archived')::int AS "dependentReplies"`;

export const replyQueue = queueFor('all');
// The diagnostics drawer only needs one chat. Reuse the identity parameters of the outer query.
export const sourceReplyQueue = queueFor('source');
