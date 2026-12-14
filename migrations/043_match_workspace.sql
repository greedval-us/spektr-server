ALTER TABLE telegram_deferred_replies ADD COLUMN edited boolean NOT NULL DEFAULT false;
ALTER TABLE telegram_source_modes ADD COLUMN ignore_edits boolean NOT NULL DEFAULT false;

CREATE TABLE match_reviews (
    viewer text NOT NULL,
    capture_id bigint NOT NULL REFERENCES captured_messages(id) ON DELETE CASCADE,
    status text NOT NULL CHECK (status IN ('new','working','done','rejected')),
    favorite boolean NOT NULL,
    tag text NOT NULL,
    note text NOT NULL,
    revision bigint NOT NULL DEFAULT 1,
    PRIMARY KEY (viewer, capture_id)
);

CREATE TABLE match_originals (
    capture_id bigint PRIMARY KEY REFERENCES captured_messages(id) ON DELETE CASCADE,
    body text NOT NULL,
    reasons jsonb NOT NULL
);

CREATE TABLE workspace_settings (
    viewer text PRIMARY KEY,
    preferences jsonb NOT NULL,
    revision bigint NOT NULL DEFAULT 1
);

CREATE TABLE workspace_audit (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    created_at timestamptz NOT NULL DEFAULT now(),
    actor text NOT NULL,
    event text NOT NULL,
    subject text NOT NULL
);

CREATE TABLE workspace_alerts (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    created_at timestamptz NOT NULL DEFAULT now(),
    event text NOT NULL,
    capture_id bigint REFERENCES captured_messages(id) ON DELETE CASCADE,
    account text
);
CREATE INDEX workspace_alert_capture ON workspace_alerts(capture_id);
CREATE FUNCTION record_workspace_alert() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_TABLE_NAME = 'captured_messages' THEN
        INSERT INTO workspace_alerts(event,capture_id) VALUES ('match',NEW.id);
    ELSE
        INSERT INTO workspace_alerts(event,account) VALUES (NEW.event,NEW.account);
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER capture_alert AFTER INSERT ON captured_messages
FOR EACH ROW EXECUTE FUNCTION record_workspace_alert();
CREATE TRIGGER error_alert AFTER INSERT ON server_logs
FOR EACH ROW WHEN (NEW.level IN ('warn','error')) EXECUTE FUNCTION record_workspace_alert();

CREATE TABLE backup_control (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    heartbeat timestamptz,
    completed_at timestamptz,
    state text NOT NULL DEFAULT 'idle' CHECK (state IN ('idle','requested','running','ready','failed'))
);
INSERT INTO backup_control DEFAULT VALUES;
