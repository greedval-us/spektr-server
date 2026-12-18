-- Last check belongs to the current queue revision. Legacy rows have no evidence.
ALTER TABLE telegram_deferred_replies
    ADD COLUMN parent_message_id integer CHECK (parent_message_id > 0),
    ADD COLUMN root_message_id integer CHECK (root_message_id > 0),
    ADD COLUMN check_stage varchar(32),
    ADD COLUMN check_result varchar(40),
    ADD COLUMN telegram_error varchar(48),
    ADD COLUMN checked_at timestamptz;
