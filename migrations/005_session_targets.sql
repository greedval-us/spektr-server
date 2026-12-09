CREATE INDEX telegram_join_targets_joined_page_idx ON telegram_join_targets (account, id DESC)
    WHERE status = 'joined';

CREATE INDEX telegram_join_targets_waiting_page_idx ON telegram_join_targets (account, id DESC)
    WHERE account IS NOT NULL AND status IN ('pending', 'assigned', 'joining', 'awaiting_approval');
