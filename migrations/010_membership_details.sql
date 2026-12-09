ALTER TABLE telegram_memberships
    ADD COLUMN details jsonb,
    ADD COLUMN details_user_id bigint,
    ADD COLUMN details_updated_at timestamptz;
