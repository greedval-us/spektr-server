-- Independent of message cursors. A channel may disappear between sweeps.
ALTER TABLE telegram_history_starts ADD COLUMN last_discussion_id bigint
    CHECK (last_discussion_id < 0);
