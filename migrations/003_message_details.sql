ALTER TABLE captured_messages
    ADD COLUMN message_details jsonb CHECK (jsonb_typeof(message_details) = 'object');
