-- Existing scenarios start at the same revision as newly created ones.
ALTER TABLE capture_scenarios
    ADD COLUMN version bigint NOT NULL DEFAULT 1 CHECK (version > 0);

-- Distinct across deletions and re-creations of the same account.
CREATE SEQUENCE capture_revision_seq;
ALTER TABLE telegram_membership_snapshots
    ADD COLUMN capture_revision bigint NOT NULL DEFAULT 0;
UPDATE telegram_membership_snapshots s SET capture_revision = nextval('capture_revision_seq')
WHERE EXISTS (SELECT FROM chat_capture_settings c WHERE c.account = s.account);

-- Cascading deletes on leave must also invalidate cached assignments. The
-- transition table lets a bulk statement mark each affected account once.
CREATE FUNCTION mark_capture_changes() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    UPDATE telegram_membership_snapshots SET capture_revision = nextval('capture_revision_seq')
    WHERE account IN (SELECT account FROM changed_chats);
    RETURN NULL;
END;
$$;
CREATE TRIGGER capture_inserted AFTER INSERT ON chat_capture_settings
    REFERENCING NEW TABLE AS changed_chats FOR EACH STATEMENT EXECUTE FUNCTION mark_capture_changes();
CREATE TRIGGER capture_updated AFTER UPDATE ON chat_capture_settings
    REFERENCING NEW TABLE AS changed_chats FOR EACH STATEMENT EXECUTE FUNCTION mark_capture_changes();
CREATE TRIGGER capture_deleted AFTER DELETE ON chat_capture_settings
    REFERENCING OLD TABLE AS changed_chats FOR EACH STATEMENT EXECUTE FUNCTION mark_capture_changes();
