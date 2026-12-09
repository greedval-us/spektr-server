ALTER TABLE telegram_cleanup_runs
    ADD COLUMN joins_resumed_at timestamptz,
    ADD CHECK (joins_resumed_at IS NULL OR status IN ('partial', 'failed'));

-- Existing Telegram waits also apply when the operator resumes joining.
UPDATE telegram_accounts a
SET join_blocked_until = greatest(a.join_blocked_until, waits.until)
FROM (
    SELECT account, max(retry_at) AS until
    FROM telegram_cleanup_runs WHERE retry_at > now() GROUP BY account
) waits
WHERE a.account = waits.account;
