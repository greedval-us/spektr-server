-- Preserve every previous high-water mark. A failed seek cannot acknowledge a range.
CREATE TABLE telegram_collection_holds (
    telegram_user_id bigint NOT NULL,
    source text NOT NULL,
    start_second integer NOT NULL,
    position_id integer NOT NULL CHECK (position_id >= 0),
    upper_probe integer NOT NULL DEFAULT 0 CHECK (upper_probe >= 0),
    reason text NOT NULL,
    attempt smallint NOT NULL CHECK (attempt BETWEEN 1 AND 3),
    retry_at timestamptz NOT NULL,
    PRIMARY KEY (telegram_user_id, source)
);

ALTER TABLE telegram_discussion_cursors
    ADD COLUMN recent_gaps jsonb NOT NULL DEFAULT '[]'::jsonb
      CHECK (jsonb_typeof(recent_gaps) = 'array' AND jsonb_array_length(recent_gaps) <= 32);

-- One additional, low-priority check after a long delay. Preserve existing timers and revisions.
ALTER TABLE telegram_deferred_replies ADD COLUMN safety_reviewed boolean NOT NULL DEFAULT false;
CREATE INDEX telegram_safety_review ON telegram_deferred_replies(telegram_user_id, checked_at)
  WHERE NOT safety_reviewed AND attempts>=8 AND retry_at IS NULL AND NOT review_pending;
