-- Keep the rolling day bounded by detection time, including delayed imports.
CREATE INDEX captured_comment_detection ON captured_messages (first_detected_at)
  INCLUDE (sent_at) WHERE jsonb_typeof(message_details->'discussion') = 'object';
