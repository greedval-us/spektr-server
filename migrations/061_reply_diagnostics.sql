-- Snapshot only the exhausted revisions from before the upgrade. No retry,
-- edit watermark, safety review, diagnostic evidence or cursor is rewritten.
CREATE TABLE telegram_reply_diagnostics (
    telegram_user_id bigint NOT NULL,
    chat_id bigint NOT NULL,
    message_id integer NOT NULL,
    revision bigint NOT NULL,
    version integer NOT NULL,
    available_at timestamptz NOT NULL DEFAULT now(),
    leased boolean NOT NULL DEFAULT false,
    PRIMARY KEY (telegram_user_id, chat_id, message_id),
    FOREIGN KEY (telegram_user_id, chat_id, message_id)
        REFERENCES telegram_deferred_replies ON DELETE CASCADE
);

INSERT INTO telegram_reply_diagnostics (telegram_user_id, chat_id, message_id, revision, version)
SELECT telegram_user_id, chat_id, message_id, revision, 35
FROM telegram_deferred_replies
WHERE safety_reviewed AND attempts>=8 AND retry_at IS NULL AND NOT review_pending
  AND last_reason NOT IN ('before_join','root_restricted');

-- A second absence is evidence of unavailability, not proof of deletion.
-- Preserve the marker (including the first observation and edit PTS) verbatim.
CREATE TABLE telegram_unavailable_messages (
    telegram_user_id bigint NOT NULL,
    chat_id bigint NOT NULL,
    message_id integer NOT NULL,
    revision bigint NOT NULL,
    item telegram_deferred_replies NOT NULL,
    archived_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (telegram_user_id, chat_id, message_id, revision)
);
