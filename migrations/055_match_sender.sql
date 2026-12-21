-- Match the feed's exact sender expression, including channels and legacy user IDs.
CREATE INDEX captured_messages_sender_feed_idx ON captured_messages
    ((coalesce(message_details#>>'{sender,id}', sender_id::text)), id DESC);
