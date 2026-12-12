-- PostgreSQL fires statement triggers even when ON CONFLICT DO NOTHING or
-- a stale version predicate leaves zero rows. Keep existing cursors valid
-- in that case. A transition table still costs only one bump per statement.
DROP TRIGGER monitored_phrases_revision ON monitored_phrases;
DROP TRIGGER monitored_users_revision ON monitored_telegram_users;
DROP TRIGGER rule_collections_revision ON rule_collections;
DROP TRIGGER collection_directory_revision ON rule_collections;
DROP FUNCTION bump_collection_revision();

CREATE OR REPLACE FUNCTION bump_rule_catalog_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP <> 'TRUNCATE' THEN
        IF NOT EXISTS (SELECT FROM changed_rows) THEN RETURN NULL; END IF;
    END IF;
    IF TG_TABLE_NAME = 'rule_collections' THEN
        UPDATE rule_collection_state SET revision = revision + 1;
    END IF;
    UPDATE rule_catalog_state SET revision = revision + 1;
    RETURN NULL;
END;
$$;

-- Transition tables require one event per trigger. Keep the insert trigger
-- after *_initialize (018) so the first rule creates the singleton first.
CREATE TRIGGER monitored_phrases_revision_insert AFTER INSERT ON monitored_phrases
    REFERENCING NEW TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION bump_rule_catalog_revision();
CREATE TRIGGER monitored_phrases_revision_update AFTER UPDATE ON monitored_phrases
    REFERENCING NEW TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION bump_rule_catalog_revision();
CREATE TRIGGER monitored_phrases_revision_delete AFTER DELETE ON monitored_phrases
    REFERENCING OLD TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION bump_rule_catalog_revision();
CREATE TRIGGER monitored_phrases_revision_truncate AFTER TRUNCATE ON monitored_phrases
    FOR EACH STATEMENT EXECUTE FUNCTION bump_rule_catalog_revision();

CREATE TRIGGER monitored_users_revision_insert AFTER INSERT ON monitored_telegram_users
    REFERENCING NEW TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION bump_rule_catalog_revision();
CREATE TRIGGER monitored_users_revision_update AFTER UPDATE ON monitored_telegram_users
    REFERENCING NEW TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION bump_rule_catalog_revision();
CREATE TRIGGER monitored_users_revision_delete AFTER DELETE ON monitored_telegram_users
    REFERENCING OLD TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION bump_rule_catalog_revision();
CREATE TRIGGER monitored_users_revision_truncate AFTER TRUNCATE ON monitored_telegram_users
    FOR EACH STATEMENT EXECUTE FUNCTION bump_rule_catalog_revision();

CREATE TRIGGER rule_collections_revision_insert AFTER INSERT ON rule_collections
    REFERENCING NEW TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION bump_rule_catalog_revision();
CREATE TRIGGER rule_collections_revision_update AFTER UPDATE ON rule_collections
    REFERENCING NEW TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION bump_rule_catalog_revision();
CREATE TRIGGER rule_collections_revision_delete AFTER DELETE ON rule_collections
    REFERENCING OLD TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION bump_rule_catalog_revision();
CREATE TRIGGER rule_collections_revision_truncate AFTER TRUNCATE ON rule_collections
    FOR EACH STATEMENT EXECUTE FUNCTION bump_rule_catalog_revision();
