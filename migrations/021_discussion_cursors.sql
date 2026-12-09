CREATE TABLE telegram_discussion_cursors (
    telegram_user_id bigint NOT NULL CHECK (telegram_user_id > 0),
    channel_id bigint NOT NULL CHECK (channel_id < 0),
    group_id bigint NOT NULL CHECK (group_id < 0),
    cursor integer NOT NULL DEFAULT 0 CHECK (cursor >= 0),
    started_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (telegram_user_id, channel_id, group_id)
);
