-- checked_at already records a successful check. The observed head of the
-- group can be ahead of position_id while chronological recovery is running.
-- A 038 row has no measurement. Do not infer a head or a cost from its cursor.
ALTER TABLE telegram_discussion_hints
    ADD COLUMN top_id integer CHECK (top_id > 0),
    ADD COLUMN duration_ms integer CHECK (duration_ms >= 0),
    ADD COLUMN rpc_ms integer CHECK (rpc_ms >= 0);
