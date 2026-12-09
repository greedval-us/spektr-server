-- These are historical values. Deleting a catalog entry must keep its capture-time snapshot.
ALTER TABLE message_matches
    ADD COLUMN rule_id bigint,
    ADD COLUMN collection_id bigint,
    ADD COLUMN collection_name text,
    ADD COLUMN comment text,
    ADD COLUMN matched_text text;
