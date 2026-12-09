ALTER TABLE telegram_discussion_cursors
    ADD COLUMN rotation_offset integer NOT NULL DEFAULT 0 CHECK (rotation_offset >= 0);

CREATE TABLE telegram_discussion_threads (
    telegram_user_id bigint NOT NULL,
    channel_id bigint NOT NULL,
    group_id bigint NOT NULL,
    post_id integer NOT NULL CHECK (post_id > 0),
    cursor integer NOT NULL CHECK (cursor >= 0),
    PRIMARY KEY (telegram_user_id, channel_id, group_id, post_id),
    FOREIGN KEY (telegram_user_id, channel_id, group_id)
        REFERENCES telegram_discussion_cursors ON DELETE CASCADE
);
