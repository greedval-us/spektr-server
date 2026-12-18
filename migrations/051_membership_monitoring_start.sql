-- Do not reset history for existing memberships on upgrade. Their exact first
-- observation is unknown, so retain the session, target and join boundaries.
ALTER TABLE telegram_memberships ADD COLUMN monitoring_started_at timestamptz;
ALTER TABLE telegram_memberships ALTER COLUMN monitoring_started_at SET DEFAULT statement_timestamp();
