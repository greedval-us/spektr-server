CREATE TABLE capture_scenarios (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 80),
    name_key text COLLATE "C" NOT NULL UNIQUE,
    collection_id bigint NOT NULL REFERENCES rule_collections(id) ON DELETE RESTRICT,
    min_priority integer NOT NULL CHECK (min_priority >= 0)
);
CREATE INDEX capture_scenarios_collection_idx ON capture_scenarios (collection_id);

-- The absence of an override preserves the original behavior for existing accounts.
CREATE TABLE chat_capture_settings (
    account text NOT NULL,
    chat_id bigint NOT NULL,
    telegram_user_id bigint NOT NULL CHECK (telegram_user_id > 0),
    paused boolean NOT NULL,
    scenario_id bigint REFERENCES capture_scenarios(id) ON DELETE RESTRICT,
    PRIMARY KEY (account, chat_id),
    FOREIGN KEY (account, chat_id) REFERENCES telegram_memberships(account, chat_id) ON DELETE CASCADE,
    CHECK (paused OR scenario_id IS NOT NULL)
);
CREATE INDEX chat_capture_settings_scenario_idx ON chat_capture_settings (scenario_id) WHERE scenario_id IS NOT NULL;
