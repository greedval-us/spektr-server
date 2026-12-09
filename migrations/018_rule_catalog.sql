CREATE TABLE rule_collections (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name text NOT NULL CHECK (name ~ '[^[:space:]]'),
    name_key text COLLATE "C" NOT NULL UNIQUE CHECK (name_key ~ '[^[:space:]]')
);

ALTER TABLE monitored_phrases
    ADD COLUMN comment text NOT NULL DEFAULT '',
    ADD COLUMN collection_id bigint REFERENCES rule_collections(id) ON DELETE SET NULL;
ALTER TABLE monitored_telegram_users
    ADD COLUMN comment text NOT NULL DEFAULT '',
    ADD COLUMN collection_id bigint REFERENCES rule_collections(id) ON DELETE SET NULL;

CREATE INDEX monitored_phrases_collection_idx ON monitored_phrases (collection_id) WHERE collection_id IS NOT NULL;
CREATE INDEX monitored_users_collection_idx ON monitored_telegram_users (collection_id) WHERE collection_id IS NOT NULL;

-- Once database rules have existed, an empty database catalog means no matches.
CREATE TABLE rule_catalog_state (initialized boolean PRIMARY KEY CHECK (initialized));
INSERT INTO rule_catalog_state
SELECT true WHERE EXISTS (SELECT FROM monitored_phrases) OR EXISTS (SELECT FROM monitored_telegram_users);

CREATE FUNCTION mark_rule_catalog_initialized() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO rule_catalog_state SELECT true
    WHERE EXISTS (SELECT FROM inserted) AND NOT EXISTS (SELECT FROM rule_catalog_state)
    ON CONFLICT DO NOTHING;
    RETURN NULL;
END;
$$;
CREATE TRIGGER monitored_phrases_initialize AFTER INSERT ON monitored_phrases
    REFERENCING NEW TABLE AS inserted FOR EACH STATEMENT EXECUTE FUNCTION mark_rule_catalog_initialized();
CREATE TRIGGER monitored_users_initialize AFTER INSERT ON monitored_telegram_users
    REFERENCING NEW TABLE AS inserted FOR EACH STATEMENT EXECUTE FUNCTION mark_rule_catalog_initialized();
