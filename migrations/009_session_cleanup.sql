ALTER TABLE telegram_cleanup_runs
    ADD COLUMN confirmation_id uuid UNIQUE,
    ADD COLUMN reason text NOT NULL DEFAULT '',
    ADD COLUMN verified boolean NOT NULL DEFAULT false,
    ADD COLUMN remaining_dialogs integer NOT NULL DEFAULT 0 CHECK (remaining_dialogs >= 0),
    ADD COLUMN unresolved_requests integer NOT NULL DEFAULT 0 CHECK (unresolved_requests >= 0),
    ADD COLUMN retry_at timestamptz;
