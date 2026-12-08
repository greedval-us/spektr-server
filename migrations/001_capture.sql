CREATE TABLE captured_messages (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    account text NOT NULL CHECK (account <> ''),
    chat_id bigint NOT NULL,
    message_id bigint NOT NULL CHECK (message_id > 0),
    sender_id bigint CHECK (sender_id > 0),
    body text NOT NULL,
    sent_at timestamptz NOT NULL,
    priority integer NOT NULL DEFAULT 0 CHECK (priority >= 0),
    UNIQUE (account, chat_id, message_id)
);

CREATE INDEX captured_messages_feed_idx
    ON captured_messages (priority DESC, sent_at DESC, id DESC);

CREATE TABLE message_matches (
    captured_message_id bigint NOT NULL REFERENCES captured_messages(id) ON DELETE CASCADE,
    kind text NOT NULL CHECK (kind IN ('phrase', 'sender')),
    value text NOT NULL CHECK (value <> ''),
    priority integer NOT NULL CHECK (priority >= 0)
);

CREATE INDEX message_matches_message_idx ON message_matches (captured_message_id);
