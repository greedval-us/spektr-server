CREATE TABLE telegram_account_restrictions (
    telegram_user_id bigint NOT NULL CHECK (telegram_user_id > 0),
    method text NOT NULL CHECK (method ~ '^[a-zA-Z][a-zA-Z0-9.]{0,95}$'),
    reason text NOT NULL CHECK (reason IN ('FROZEN_METHOD_INVALID', 'PEER_FLOOD')),
    detected_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (telegram_user_id, method)
);
