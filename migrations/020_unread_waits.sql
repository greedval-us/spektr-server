CREATE TABLE telegram_unread_waits (
    telegram_user_id bigint PRIMARY KEY CHECK (telegram_user_id > 0),
    blocked_until timestamptz NOT NULL
);
