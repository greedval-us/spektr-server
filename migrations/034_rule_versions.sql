-- User IDs can be edited and reused. A new row must never acquire the
-- revision of a deleted row, even if both use the same Telegram ID.
CREATE SEQUENCE rule_version_seq;
ALTER TABLE monitored_phrases ADD COLUMN version bigint NOT NULL DEFAULT nextval('rule_version_seq');
ALTER TABLE monitored_telegram_users ADD COLUMN version bigint NOT NULL DEFAULT nextval('rule_version_seq');
ALTER TABLE rule_collections ADD COLUMN version bigint NOT NULL DEFAULT nextval('rule_version_seq');

-- Includes external updates and the SET NULL caused by deleting a collection.
CREATE FUNCTION bump_rule_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    NEW.version := nextval('rule_version_seq');
    RETURN NEW;
END;
$$;
CREATE TRIGGER phrase_version BEFORE UPDATE ON monitored_phrases
    FOR EACH ROW EXECUTE FUNCTION bump_rule_version();
CREATE TRIGGER sender_version BEFORE UPDATE ON monitored_telegram_users
    FOR EACH ROW EXECUTE FUNCTION bump_rule_version();
CREATE TRIGGER collection_version BEFORE UPDATE ON rule_collections
    FOR EACH ROW EXECUTE FUNCTION bump_rule_version();
