ALTER TABLE telegram_join_targets
    ADD COLUMN approval_requested_at timestamptz,
    ADD COLUMN approval_alias boolean NOT NULL DEFAULT false;

-- Two opaque invites can reveal the same peer after their requests were sent.
-- Keep one reservation; each applicant still needs the peer ID for checks and removal.
DROP INDEX telegram_join_targets_chat_id_key;
CREATE UNIQUE INDEX telegram_join_targets_chat_id_key ON telegram_join_targets (chat_id)
    WHERE chat_id IS NOT NULL AND status NOT IN ('already_member', 'left', 'needs_invite')
      AND NOT (status = 'awaiting_approval' AND approval_alias);

-- Older versions marked a failed membership lookup as a failed join. Telegram
-- had already accepted the application for these explicitly flagged rows.
UPDATE telegram_join_targets
SET status = 'awaiting_approval', approval_requested_at = statement_timestamp(),
    approval_check_failed = false
WHERE account IS NOT NULL AND (status = 'awaiting_approval' OR (status = 'failed' AND approval_check_failed));
