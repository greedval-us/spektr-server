ALTER TABLE telegram_join_targets
    ADD COLUMN failure_reason text CHECK (failure_reason IN (
        'invalid_link', 'restricted', 'capacity', 'telegram_wait', 'temporary', 'failed'
    )),
    ADD COLUMN approval_check_failed boolean NOT NULL DEFAULT false,
    ADD COLUMN assigned_from_queue_at timestamptz;
