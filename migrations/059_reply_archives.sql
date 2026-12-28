-- Keep the original queue (including revisions and deadlines) intact. A confirmed
-- departure suspends a chat for this Telegram identity until a newer scan sees it.
CREATE TABLE telegram_reply_archives (
    telegram_user_id bigint NOT NULL,
    chat_id bigint NOT NULL,
    archived_at timestamptz NOT NULL,
    PRIMARY KEY (telegram_user_id, chat_id)
);

INSERT INTO telegram_reply_archives (telegram_user_id, chat_id, archived_at)
SELECT a.telegram_user_id, d.peer_id, max(r.finished_at)
FROM telegram_cleanup_runs r
JOIN telegram_cleanup_dialogs d ON d.cleanup_id = r.id
JOIN telegram_accounts a ON a.account = r.account
WHERE r.verified AND r.status = 'succeeded' AND r.finished_at IS NOT NULL
  AND d.status = 'left' AND d.kind <> 'private'
  AND EXISTS (SELECT FROM telegram_deferred_replies q
              WHERE q.telegram_user_id = a.telegram_user_id AND q.chat_id = d.peer_id)
  -- A delayed pre-exit scan cannot override a verified departure.
  AND NOT EXISTS (SELECT FROM telegram_membership_snapshots s JOIN telegram_memberships m USING (account)
                  WHERE s.account = a.account AND s.telegram_user_id = a.telegram_user_id AND m.chat_id = d.peer_id
                    AND coalesce(s.scan_started_at, s.synced_at) >= r.finished_at)
  AND NOT EXISTS (SELECT FROM telegram_join_targets t WHERE t.account = a.account
                  AND t.chat_id = d.peer_id AND t.status <> 'left')
GROUP BY a.telegram_user_id, d.peer_id;
