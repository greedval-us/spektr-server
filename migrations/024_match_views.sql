CREATE TABLE match_views (
    viewer text NOT NULL CHECK (viewer <> ''),
    captured_message_id bigint NOT NULL REFERENCES captured_messages(id) ON DELETE CASCADE,
    PRIMARY KEY (viewer, captured_message_id)
);

CREATE INDEX match_views_capture_idx ON match_views (captured_message_id);
