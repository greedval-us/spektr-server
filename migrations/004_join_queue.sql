ALTER TABLE telegram_accounts
    ADD COLUMN join_blocked_until timestamptz,
    ADD COLUMN join_capacity_reached boolean NOT NULL DEFAULT false;

ALTER TABLE telegram_join_targets
    ADD COLUMN next_join_at timestamptz NOT NULL DEFAULT now(),
    ADD COLUMN join_failures integer NOT NULL DEFAULT 0 CHECK (join_failures >= 0);

CREATE INDEX telegram_join_targets_due_idx ON telegram_join_targets (next_join_at, id)
    WHERE status IN ('pending', 'assigned', 'joining', 'awaiting_approval');
