-- The empty state still selects file-based rules. The first insert creates
-- the singleton via migration 018. Changes roll back with their transaction.
ALTER TABLE rule_catalog_state ADD COLUMN revision bigint NOT NULL DEFAULT 0;

CREATE FUNCTION bump_rule_catalog_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    UPDATE rule_catalog_state SET revision = revision + 1;
    RETURN NULL;
END;
$$;

CREATE TRIGGER monitored_phrases_revision AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON monitored_phrases
    FOR EACH STATEMENT EXECUTE FUNCTION bump_rule_catalog_revision();
CREATE TRIGGER monitored_users_revision AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON monitored_telegram_users
    FOR EACH STATEMENT EXECUTE FUNCTION bump_rule_catalog_revision();
CREATE TRIGGER rule_collections_revision AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON rule_collections
    FOR EACH STATEMENT EXECUTE FUNCTION bump_rule_catalog_revision();
