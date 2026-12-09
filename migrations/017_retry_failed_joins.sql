-- A failed poll after Telegram accepted an application belongs to its original applicant.
UPDATE telegram_join_targets
SET status = 'awaiting_approval',
    approval_requested_at = coalesce(approval_requested_at, statement_timestamp()),
    approval_check_failed = false
WHERE status = 'failed' AND account IS NOT NULL
  AND (approval_requested_at IS NOT NULL OR approval_check_failed OR approval_alias);

-- Requeue the failures present at upgrade. The worker checks membership before joining.
UPDATE telegram_join_targets
SET status = CASE WHEN account IS NULL THEN 'pending' ELSE 'joining' END,
    next_join_at = statement_timestamp(), join_failures = 0, failure_reason = NULL
WHERE status = 'failed' AND target_kind IN ('username', 'invite_hash')
  AND approval_requested_at IS NULL AND NOT approval_check_failed AND NOT approval_alias;
