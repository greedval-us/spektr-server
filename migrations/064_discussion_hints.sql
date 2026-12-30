-- Rebuildable scheduling hints only. The collection cursors and permissions
-- remain independent, including when an account leaves or changes a group.
CREATE TABLE telegram_discussion_hints (
    telegram_user_id bigint NOT NULL CHECK (telegram_user_id > 0),
    channel_id bigint NOT NULL CHECK (channel_id < 0),
    group_id bigint NOT NULL CHECK (group_id < 0 AND group_id <> channel_id),
    position_id integer NOT NULL CHECK (position_id >= 0),
    checked_at timestamptz NOT NULL,
    next_at timestamptz NOT NULL,
    requests integer NOT NULL CHECK (requests >= 0),
    comments integer NOT NULL CHECK (comments >= 0),
    roots jsonb NOT NULL CHECK (jsonb_typeof(roots) = 'array' AND jsonb_array_length(roots) <= 32),
    activity jsonb NOT NULL CHECK (jsonb_typeof(activity) = 'array' AND jsonb_array_length(activity) <= 168),
    PRIMARY KEY (telegram_user_id, channel_id)
);
CREATE INDEX telegram_discussion_hints_recent
    ON telegram_discussion_hints (telegram_user_id, checked_at DESC, channel_id);
