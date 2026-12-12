-- An append can reuse a count through last_id. Commits can arrive out of ID
-- order, so allocate the revision under the same row lock as the watermark.
-- The empty viewer is reserved for changes affecting the entire feed.
CREATE TABLE match_count_revisions (
    viewer text PRIMARY KEY,
    revision bigint NOT NULL DEFAULT 1,
    last_id bigint NOT NULL DEFAULT 0
);
INSERT INTO match_count_revisions (viewer, last_id)
SELECT '', coalesce(max(id), 0) FROM captured_messages;

CREATE FUNCTION record_match_changes() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    first_id bigint;
    final_id bigint;
BEGIN
    SELECT min(captured_message_id), max(captured_message_id) INTO first_id, final_id FROM changed_matches;
    IF first_id IS NOT NULL THEN
        UPDATE match_count_revisions SET
            revision = revision + (TG_OP = 'UPDATE' OR first_id <= last_id)::integer,
            last_id = greatest(last_id, final_id)
        WHERE viewer = '';
    END IF;
    RETURN NULL;
END;
$$;
CREATE TRIGGER match_append AFTER INSERT ON message_matches
    REFERENCING NEW TABLE AS changed_matches FOR EACH STATEMENT EXECUTE FUNCTION record_match_changes();
CREATE TRIGGER match_update AFTER UPDATE ON message_matches
    REFERENCING NEW TABLE AS changed_matches FOR EACH STATEMENT EXECUTE FUNCTION record_match_changes();

CREATE FUNCTION invalidate_match_count() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    UPDATE match_count_revisions SET revision = revision + 1 WHERE viewer = '';
    RETURN NULL;
END;
$$;
CREATE TRIGGER reasons_removed AFTER DELETE OR TRUNCATE ON message_matches
    FOR EACH STATEMENT EXECUTE FUNCTION invalidate_match_count();
CREATE TRIGGER captures_removed AFTER DELETE OR TRUNCATE ON captured_messages
    FOR EACH STATEMENT EXECUTE FUNCTION invalidate_match_count();

-- Protected sources can hide previously visible replies across accounts.
-- A normal capture becomes countable only once its reasons are inserted.
CREATE TRIGGER restricted_source_inserted AFTER INSERT ON captured_messages
    FOR EACH ROW WHEN (NEW.message_details->>'protectedContent' = 'true'
        OR coalesce(NEW.message_details->>'ttlSeconds', '0') <> '0'
        OR coalesce(NEW.message_details#>>'{media,ttlSeconds}', '0') <> '0')
    EXECUTE FUNCTION invalidate_match_count();
CREATE TRIGGER capture_visibility_changed AFTER UPDATE ON captured_messages
    FOR EACH ROW WHEN ((OLD.account, OLD.chat_id, OLD.message_id, OLD.message_details)
        IS DISTINCT FROM (NEW.account, NEW.chat_id, NEW.message_id, NEW.message_details))
    EXECUTE FUNCTION invalidate_match_count();

CREATE FUNCTION record_view_changes() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO match_count_revisions (viewer)
    SELECT DISTINCT viewer FROM new_views ORDER BY viewer
    ON CONFLICT (viewer) DO UPDATE SET revision = match_count_revisions.revision + 1;
    RETURN NULL;
END;
$$;
CREATE TRIGGER views_added AFTER INSERT ON match_views
    REFERENCING NEW TABLE AS new_views FOR EACH STATEMENT EXECUTE FUNCTION record_view_changes();
CREATE TRIGGER views_changed AFTER UPDATE OR DELETE OR TRUNCATE ON match_views
    FOR EACH STATEMENT EXECUTE FUNCTION invalidate_match_count();
