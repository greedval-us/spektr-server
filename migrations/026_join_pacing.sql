CREATE TABLE telegram_join_pacing (
    telegram_user_id bigint PRIMARY KEY CHECK (telegram_user_id > 0),
    next_attempt_at timestamptz NOT NULL
);
