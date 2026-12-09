CREATE TABLE telegram_membership_snapshots (
    account text PRIMARY KEY,
    telegram_user_id bigint NOT NULL CHECK (telegram_user_id > 0),
    synced_at timestamptz NOT NULL
);

CREATE TABLE telegram_memberships (
    account text NOT NULL REFERENCES telegram_membership_snapshots (account) ON DELETE CASCADE,
    chat_id bigint NOT NULL CHECK (chat_id < 0),
    title text NOT NULL,
    username text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('group', 'channel')),
    PRIMARY KEY (account, chat_id)
);
