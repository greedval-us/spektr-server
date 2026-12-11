CREATE INDEX server_logs_session_errors_idx ON server_logs (account, id DESC)
    WHERE account IS NOT NULL AND level IN ('warn','error')
      AND event IN ('telegram.login','telegram.connect','telegram.rpc','telegram.updates');

CREATE INDEX server_logs_legacy_session_errors_idx ON server_logs ((context->>'userId'), id DESC)
    WHERE account IS NULL AND level IN ('warn','error')
      AND event IN ('telegram.login','telegram.connect','telegram.rpc','telegram.updates');
