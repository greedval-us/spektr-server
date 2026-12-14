-- Account names can be reused. Topic 0 is the ordinary, non-threaded timeline.
CREATE TABLE telegram_history_starts (
    telegram_user_id bigint PRIMARY KEY CHECK (telegram_user_id > 0),
    started_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO telegram_history_starts (telegram_user_id)
SELECT DISTINCT telegram_user_id FROM telegram_accounts WHERE telegram_user_id IS NOT NULL;

CREATE TABLE telegram_history_cursors (
    telegram_user_id bigint NOT NULL REFERENCES telegram_history_starts,
    chat_id bigint NOT NULL CHECK (chat_id < 0),
    topic_id integer NOT NULL CHECK (topic_id >= 0),
    cursor integer NOT NULL CHECK (cursor >= 0),
    PRIMARY KEY (telegram_user_id, chat_id, topic_id)
);
