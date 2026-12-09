ALTER TABLE telegram_join_targets
    DROP CONSTRAINT telegram_join_targets_failure_reason_check,
    ADD CONSTRAINT telegram_join_targets_failure_reason_check CHECK (failure_reason IN (
        'invalid_link', 'restricted', 'capacity', 'telegram_wait', 'temporary', 'failed',
        'expired_invite', 'payment_required', 'group_full', 'not_a_group', 'session_unauthorized', 'account_frozen'
    ));
