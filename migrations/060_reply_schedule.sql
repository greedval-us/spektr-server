-- All state is derived. Keep revisions, edit markers, attempts, original deadlines and cursors.
CREATE INDEX telegram_reply_negative_root
  ON telegram_deferred_replies (telegram_user_id, chat_id, root_message_id, checked_at DESC)
  WHERE last_reason IN ('root_missing','root_unverified') AND root_message_id < message_id
    AND checked_at IS NOT NULL AND check_result IS DISTINCT FROM 'limited';

-- A recent negative lookup delays siblings for at most one initial retry interval.
-- It proves neither deletion nor discussion membership. Fresh edits start as queued.
CREATE VIEW telegram_reply_schedule AS
SELECT q.*,
  CASE q.last_reason WHEN 'before_join' THEN 'archived_before_join'
                     WHEN 'root_restricted' THEN 'archived_protected' END AS archive_state,
  CASE WHEN q.retry_at IS NOT NULL THEN greatest(q.retry_at, recent.until_at) END AS scheduled_at,
  CASE WHEN NOT q.safety_reviewed AND q.attempts>=8 AND q.retry_at IS NULL AND NOT q.review_pending
         AND q.checked_at IS NOT NULL AND q.last_reason IN ('missing','root_missing','root_unverified','request_failed')
       THEN greatest(q.checked_at + interval '24 hours', recent.until_at) END AS review_after
FROM (
  SELECT r.*, CASE WHEN last_reason IN ('root_missing','root_unverified') AND root_message_id < message_id
                   THEN root_message_id END AS dependency_id
  FROM telegram_deferred_replies r
) q
LEFT JOIN LATERAL (
  SELECT sibling.checked_at + interval '5 minutes' AS until_at
  FROM telegram_deferred_replies sibling
  WHERE sibling.telegram_user_id=q.telegram_user_id AND sibling.chat_id=q.chat_id
    AND sibling.root_message_id=q.dependency_id AND sibling.message_id<>q.message_id
    AND sibling.last_reason IN ('root_missing','root_unverified') AND sibling.root_message_id < sibling.message_id
    AND sibling.check_result IS DISTINCT FROM 'limited' AND sibling.checked_at > now() - interval '5 minutes'
  ORDER BY sibling.checked_at DESC LIMIT 1
) recent ON true;
