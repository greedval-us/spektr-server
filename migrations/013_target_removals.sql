-- Removal jobs share list cursors with join targets. They keep the Telegram
-- identity so a reconnect with a different account cannot leave a chat.
CREATE TABLE telegram_target_removals (
    id bigint PRIMARY KEY DEFAULT nextval('telegram_join_targets_id_seq'),
    account text NOT NULL,
    telegram_user_id bigint NOT NULL CHECK (telegram_user_id > 0),
    chat_id bigint CHECK (chat_id < 0),
    target_kind text NOT NULL CHECK (target_kind IN ('username', 'invite_hash', 'chat_id')),
    target_value text NOT NULL,
    title text NOT NULL DEFAULT '',
    check_approval boolean NOT NULL,
    status text NOT NULL DEFAULT 'removing' CHECK (status IN ('removing','remove_failed','removed')),
    failure_reason text,
    requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    finished_at timestamptz,
    next_attempt_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX telegram_target_removals_due ON telegram_target_removals (account, next_attempt_at, id)
    WHERE status = 'removing';
CREATE INDEX telegram_target_removals_peer ON telegram_target_removals (chat_id,account);
CREATE INDEX telegram_target_removals_reference ON telegram_target_removals (target_kind,target_value)
    WHERE status <> 'removed';
