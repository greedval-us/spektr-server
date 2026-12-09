CREATE INDEX message_matches_collection_name_idx ON message_matches (collection_name)
    WHERE collection_name <> '';
