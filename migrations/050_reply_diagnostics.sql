-- Existing rows have no reliable failure classification. Do not change their schedules.
ALTER TABLE telegram_deferred_replies
    ADD COLUMN last_reason text NOT NULL DEFAULT 'unknown'
    CHECK (last_reason IN ('unknown','queued','paused','transient','access','missing','before_join','unresolved','request_failed'));
ALTER TABLE telegram_deferred_replies ALTER COLUMN last_reason SET DEFAULT 'queued';
