-- Allocate cursor IDs at commit. The lock spans allocation through commit so
-- another writer cannot publish a larger ID before this one becomes visible.
CREATE OR REPLACE FUNCTION record_workspace_alert() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(TG_TABLE_SCHEMA || ':spektr-alert-publication', 0));
    IF TG_TABLE_NAME = 'captured_messages' THEN
        INSERT INTO workspace_alerts(event,capture_id)
        SELECT 'match',id FROM captured_messages WHERE id=NEW.id;
    ELSE
        INSERT INTO workspace_alerts(event,account) VALUES (NEW.event,NEW.account);
    END IF;
    RETURN NEW;
END $$;

DROP TRIGGER capture_alert ON captured_messages;
CREATE CONSTRAINT TRIGGER capture_alert AFTER INSERT ON captured_messages
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION record_workspace_alert();

DROP TRIGGER error_alert ON server_logs;
CREATE CONSTRAINT TRIGGER error_alert AFTER INSERT ON server_logs
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.level IN ('warn','error'))
EXECUTE FUNCTION record_workspace_alert();
