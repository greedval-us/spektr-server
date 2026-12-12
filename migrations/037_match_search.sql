-- Split search by owner so editing a reason never rewrites the entire capture.
-- All inputs to concat_ws are text, independent of date, time zone and locale.
CREATE FUNCTION capture_search_text(body text, account text, chat_id bigint,
    sender_id bigint, message_id bigint, details jsonb) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT lower(concat_ws(chr(10), body, account,
        coalesce(nullif(details#>>'{chat,title}', ''), '@' || nullif(details#>>'{chat,username}', ''), chat_id::text),
        coalesce(nullif(concat_ws(' ', nullif(details#>>'{sender,firstName}', ''),
                                       nullif(details#>>'{sender,lastName}', '')), ''),
                 nullif(details#>>'{sender,title}', ''), nullif(details->>'postAuthor', ''),
                 '@' || nullif(details#>>'{sender,username}', ''), details#>>'{sender,id}', sender_id::text, ''),
        chat_id::text, sender_id::text, message_id::text, details#>>'{sender,id}', details->>'postAuthor',
        '@' || (details#>>'{chat,username}'), '@' || (details#>>'{sender,username}'),
        details#>>'{discussion,channelId}', details#>>'{discussion,postUrl}', details#>>'{discussion,commentUrl}')
        COLLATE pg_catalog.pg_c_utf8)
$$;

CREATE FUNCTION reason_search_text(value text, matched text, collection text, note text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT lower(concat_ws(chr(10), value, matched, collection, note) COLLATE pg_catalog.pg_c_utf8)
$$;

-- Managed databases may not allow extension installation. Keep literal
-- search available in that case. The operator can install the indexes later.
DO $$
DECLARE
    trgm_schema name;
BEGIN
    IF NOT EXISTS (SELECT FROM pg_extension WHERE extname = 'pg_trgm') THEN
        -- A schema-scoped installation (including tests) must not change public.
        IF current_schema() <> 'public' THEN RETURN; END IF;
        BEGIN
            CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;
        EXCEPTION WHEN insufficient_privilege OR feature_not_supported OR undefined_file OR invalid_schema_name THEN
            RAISE NOTICE 'pg_trgm unavailable, using unindexed feed search';
            RETURN;
        END;
    END IF;
    SELECT n.nspname INTO trgm_schema FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
        WHERE e.extname = 'pg_trgm';
    IF NOT has_schema_privilege(trgm_schema, 'USAGE') THEN RETURN; END IF;
    EXECUTE format('CREATE INDEX captured_messages_search_idx ON captured_messages USING gin
        (capture_search_text(body, account, chat_id, sender_id, message_id, message_details)
         COLLATE pg_catalog.pg_c_utf8 %I.gin_trgm_ops)', trgm_schema);
    EXECUTE format('CREATE INDEX message_matches_search_idx ON message_matches USING gin
        (reason_search_text(value, matched_text, collection_name, comment)
         COLLATE pg_catalog.pg_c_utf8 %I.gin_trgm_ops)', trgm_schema);
END;
$$;
