CREATE TABLE telegram_login_guards (
    phone_key bytea PRIMARY KEY CHECK (octet_length(phone_key) = 32),
    attempt_id uuid,
    next_at timestamptz NOT NULL
);
