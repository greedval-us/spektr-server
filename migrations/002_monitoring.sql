CREATE TABLE server_logs (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    created_at timestamptz NOT NULL DEFAULT now(),
    level text NOT NULL CHECK (level IN ('debug', 'info', 'warn', 'error')),
    event text NOT NULL CHECK (event ~ '[^[:space:]]'),
    message text NOT NULL CHECK (message ~ '[^[:space:]]'),
    account text,
    context jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(context) = 'object')
);

CREATE INDEX server_logs_created_at_idx ON server_logs (created_at DESC, id DESC);

CREATE TABLE telegram_accounts (
    account text COLLATE "C" PRIMARY KEY CHECK (
        account ~ '^[a-z0-9][a-z0-9_-]{0,63}$'
        AND account !~ '^(con|prn|aux|nul|com[1-9]|lpt[1-9])$'
    ),
    telegram_user_id bigint NOT NULL UNIQUE CHECK (telegram_user_id > 0),
    accepts_joins boolean NOT NULL DEFAULT false
);

CREATE TABLE telegram_cleanup_runs (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    account text COLLATE "C" NOT NULL REFERENCES telegram_accounts(account),
    status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'succeeded', 'partial', 'failed')),
    requested_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz,
    CHECK ((status IN ('succeeded', 'partial', 'failed')) = (finished_at IS NOT NULL))
);

CREATE UNIQUE INDEX telegram_cleanup_runs_active_idx ON telegram_cleanup_runs (account)
    WHERE status IN ('queued', 'running');
CREATE INDEX telegram_cleanup_runs_account_idx ON telegram_cleanup_runs (account, id DESC);

CREATE TABLE telegram_cleanup_dialogs (
    cleanup_id bigint NOT NULL REFERENCES telegram_cleanup_runs(id) ON DELETE CASCADE,
    peer_id bigint NOT NULL,
    kind text NOT NULL CHECK (kind IN ('private', 'group', 'supergroup', 'channel')),
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'left', 'removed', 'blocked', 'failed')),
    error_code text,
    CHECK ((kind = 'private' AND peer_id > 0) OR (kind <> 'private' AND peer_id < 0)),
    CHECK (kind <> 'private' OR status <> 'left'),
    PRIMARY KEY (cleanup_id, peer_id)
);

CREATE TABLE telegram_join_targets (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    -- A target is shared by all accounts until the server assigns it.
    account text COLLATE "C" REFERENCES telegram_accounts(account),
    target_kind text NOT NULL CHECK (target_kind IN ('username', 'invite_hash')),
    target_value text COLLATE "C" NOT NULL,
    chat_id bigint UNIQUE CHECK (chat_id < 0),
    status text NOT NULL DEFAULT 'pending' CHECK (
        status IN ('pending', 'assigned', 'joining', 'awaiting_approval', 'joined', 'failed')
    ),
    created_at timestamptz NOT NULL DEFAULT now(),
    -- Usernames are stored without @ and invite hashes retain their case.
    CHECK (
        (target_kind = 'username' AND target_value ~ '^[a-z0-9_]+$')
        OR (target_kind = 'invite_hash' AND target_value ~ '^[a-zA-Z0-9_-]+$')
    ),
    CHECK ((status = 'pending') = (account IS NULL)),
    CHECK (status <> 'joined' OR chat_id IS NOT NULL),
    UNIQUE (target_kind, target_value)
);

CREATE INDEX telegram_join_targets_account_idx ON telegram_join_targets (account) WHERE account IS NOT NULL;

CREATE TABLE monitored_phrases (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    phrase text NOT NULL CHECK (phrase ~ '[^[:space:]]'),
    -- Writers use the same trim, NFC, lowercase and NFC sequence as the rule matcher.
    phrase_key text COLLATE "C" NOT NULL UNIQUE CHECK (phrase_key ~ '[^[:space:]]'),
    priority integer NOT NULL DEFAULT 0 CHECK (priority >= 0),
    enabled boolean NOT NULL DEFAULT true
);

CREATE TABLE monitored_telegram_users (
    user_id bigint PRIMARY KEY CHECK (user_id > 0),
    priority integer NOT NULL DEFAULT 0 CHECK (priority >= 0),
    enabled boolean NOT NULL DEFAULT true
);
