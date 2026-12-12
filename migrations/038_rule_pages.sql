-- The collection picker only changes when the directory itself changes.
CREATE TABLE rule_collection_state (
    singleton boolean PRIMARY KEY CHECK (singleton),
    revision bigint NOT NULL DEFAULT 0
);
INSERT INTO rule_collection_state(singleton) VALUES (true);

CREATE FUNCTION bump_collection_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    UPDATE rule_collection_state SET revision = revision + 1;
    RETURN NULL;
END;
$$;

CREATE TRIGGER collection_directory_revision
    AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON rule_collections
    FOR EACH STATEMENT EXECUTE FUNCTION bump_collection_revision();

-- Let each source produce ordered keys without sorting comments and phrases.
CREATE INDEX monitored_phrases_page_idx ON monitored_phrases(priority DESC, id);
CREATE INDEX monitored_users_page_idx ON monitored_telegram_users(priority DESC, user_id);
