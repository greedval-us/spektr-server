-- Older complete snapshots have no recorded start time; their absence of a chat
-- cannot invalidate a concurrent or subsequently observed join.
ALTER TABLE telegram_membership_snapshots ADD COLUMN scan_started_at timestamptz;

ALTER TABLE telegram_join_targets
    ADD COLUMN membership_observed_at timestamptz,
    ADD COLUMN recheck_membership boolean NOT NULL DEFAULT false,
    DROP CONSTRAINT telegram_join_targets_status_check,
    DROP CONSTRAINT telegram_join_targets_chat_id_key,
    ADD CONSTRAINT telegram_join_targets_status_check CHECK (
        status IN ('pending', 'assigned', 'joining', 'awaiting_approval', 'joined', 'failed', 'already_member', 'left')
    ),
    ADD CHECK (status NOT IN ('already_member', 'left') OR chat_id IS NOT NULL);

-- A second reference can record a confirmed membership but cannot make a second reservation.
CREATE UNIQUE INDEX telegram_join_targets_chat_id_key ON telegram_join_targets (chat_id)
    WHERE chat_id IS NOT NULL AND status NOT IN ('already_member', 'left');
CREATE INDEX telegram_join_targets_covered_chat_idx ON telegram_join_targets (chat_id)
    WHERE status IN ('joined', 'already_member');
CREATE INDEX telegram_join_targets_recheck_idx ON telegram_join_targets (account, id)
    WHERE recheck_membership;
CREATE INDEX telegram_memberships_chat_idx ON telegram_memberships (chat_id, account);
CREATE INDEX telegram_memberships_username_idx ON telegram_memberships (lower(username COLLATE "C"))
    WHERE username <> '';
