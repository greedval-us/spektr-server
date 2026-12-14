-- Keep the date independent of the notification retention window.
ALTER TABLE captured_messages ADD COLUMN first_detected_at timestamptz;
ALTER TABLE captured_messages ALTER COLUMN first_detected_at SET DEFAULT now();
UPDATE captured_messages c SET first_detected_at=a.first_seen
FROM (SELECT capture_id,min(created_at) AS first_seen FROM workspace_alerts
      WHERE event='match' GROUP BY capture_id) a WHERE c.id=a.capture_id;

CREATE INDEX workspace_alerts_age ON workspace_alerts(created_at,id);
CREATE INDEX workspace_audit_age ON workspace_audit(created_at,id);
ALTER TABLE backup_control ADD COLUMN retry_at timestamptz,
    ADD COLUMN backup_free_percent integer,
    ADD COLUMN database_free_percent integer,
    ADD COLUMN measured_at timestamptz;
