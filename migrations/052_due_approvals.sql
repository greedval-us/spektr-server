-- Keep paced workers off the (usually much larger) waiting queue.
CREATE INDEX telegram_join_targets_approval_due_idx ON telegram_join_targets (next_join_at, id)
    WHERE status = 'awaiting_approval';
