-- One extra inspection of legacy markers, only through an authorized reader.
-- Keep the original reason, revision, edit watermark and all scheduled timers.
ALTER TABLE telegram_deferred_replies
    DROP CONSTRAINT telegram_deferred_replies_last_reason_check,
    ADD COLUMN review_pending boolean NOT NULL DEFAULT false,
    ADD CONSTRAINT telegram_deferred_replies_last_reason_check CHECK (
        last_reason IN ('unknown','queued','paused','transient','access','missing','before_join',
                        'unresolved','request_failed','root_missing','root_restricted','root_unverified')
    );

UPDATE telegram_deferred_replies SET review_pending = true
WHERE retry_at IS NULL AND attempts >= 8 AND last_reason IN ('unknown','unresolved');

CREATE INDEX deferred_review_pending ON telegram_deferred_replies (telegram_user_id, chat_id, message_id)
    WHERE review_pending AND retry_at IS NULL;
