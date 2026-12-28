-- Identity-scoped evidence. Neither a failed lookup nor one missing dialog proves deletion.
CREATE SEQUENCE telegram_access_revision;
CREATE TABLE telegram_unavailable_groups (
  telegram_user_id bigint NOT NULL,
  chat_id bigint NOT NULL,
  account text NOT NULL,
  title text NOT NULL DEFAULT '',
  username text NOT NULL DEFAULT '',
  status text NOT NULL CHECK (status IN ('membership_missing','access_lost','invalid_peer','restricted','archived','recovered')),
  reason text NOT NULL,
  last_error text NOT NULL DEFAULT '',
  first_failed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_checked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  missing_since timestamptz,
  next_check_at timestamptz,
  failure_count integer NOT NULL DEFAULT 1,
  archived_at timestamptz,
  recovered_at timestamptz,
  replacement_account text,
  revision bigint NOT NULL DEFAULT nextval('telegram_access_revision'),
  PRIMARY KEY (telegram_user_id,chat_id)
);
ALTER SEQUENCE telegram_access_revision OWNED BY telegram_unavailable_groups.revision;

CREATE TABLE telegram_access_events (
  revision bigint PRIMARY KEY,
  telegram_user_id bigint NOT NULL,
  chat_id bigint NOT NULL,
  status text NOT NULL,
  reason text NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX telegram_access_history ON telegram_access_events(telegram_user_id,chat_id,revision DESC);

CREATE FUNCTION record_group_access() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' OR (OLD.status,OLD.reason,OLD.failure_count) IS DISTINCT FROM
                       (NEW.status,NEW.reason,NEW.failure_count) THEN
    INSERT INTO telegram_access_events(revision,telegram_user_id,chat_id,status,reason)
      VALUES(NEW.revision,NEW.telegram_user_id,NEW.chat_id,NEW.status,NEW.reason);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER group_access_change AFTER INSERT OR UPDATE ON telegram_unavailable_groups
FOR EACH ROW EXECUTE FUNCTION record_group_access();

-- Typed copies retain exact timestamps, edit PTS, revisions and the one-time review reservation.
CREATE TABLE telegram_suspended_replies (
  telegram_user_id bigint NOT NULL,
  chat_id bigint NOT NULL,
  message_id integer NOT NULL,
  revision bigint NOT NULL,
  item telegram_deferred_replies NOT NULL,
  diagnostic telegram_reply_diagnostics,
  superseded_at timestamptz,
  archived_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(telegram_user_id,chat_id,message_id,revision)
);

-- Seed evidence only. No existing queue, cursor or membership changes during upgrade.
INSERT INTO telegram_unavailable_groups(telegram_user_id,chat_id,account,status,reason,archived_at)
SELECT x.telegram_user_id,x.chat_id,a.account,'archived','departed',x.archived_at
FROM telegram_reply_archives x JOIN telegram_accounts a USING(telegram_user_id);

INSERT INTO telegram_unavailable_groups(telegram_user_id,chat_id,account,title,username,
  status,reason,missing_since,last_checked_at)
SELECT DISTINCT ON (a.telegram_user_id,t.chat_id)
  a.telegram_user_id,t.chat_id,a.account,coalesce(t.title,''),
  CASE WHEN t.target_kind='username' THEN t.target_value ELSE '' END,
  'membership_missing','membership_missing',s.scan_started_at,s.synced_at
FROM telegram_join_targets t JOIN telegram_accounts a USING(account)
JOIN telegram_membership_snapshots s USING(account,telegram_user_id)
WHERE t.status IN ('joined','already_member') AND t.chat_id IS NOT NULL
  AND s.scan_started_at>coalesce(t.membership_observed_at,t.created_at)
  AND NOT EXISTS (SELECT FROM telegram_memberships m WHERE m.account=t.account AND m.chat_id=t.chat_id)
ORDER BY a.telegram_user_id,t.chat_id,t.id
ON CONFLICT DO NOTHING;
