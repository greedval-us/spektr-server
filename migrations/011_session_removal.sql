ALTER TABLE telegram_join_targets
    DROP CONSTRAINT telegram_join_targets_target_kind_check,
    DROP CONSTRAINT telegram_join_targets_status_check,
    DROP CONSTRAINT telegram_join_targets_check,
    DROP CONSTRAINT telegram_join_targets_check1,
    ADD COLUMN title text NOT NULL DEFAULT '',
    ADD CHECK (
        (target_kind = 'username' AND target_value ~ '^[a-z0-9_]+$')
        OR (target_kind = 'invite_hash' AND target_value ~ '^[a-zA-Z0-9_-]+$')
        OR (target_kind = 'chat_id' AND chat_id IS NOT NULL AND target_value = chat_id::text)
    ),
    ADD CHECK (status IN (
        'pending', 'assigned', 'joining', 'awaiting_approval', 'joined', 'failed', 'already_member', 'left', 'needs_invite'
    )),
    ADD CHECK (status IN ('left', 'failed') OR ((status IN ('pending', 'needs_invite')) = (account IS NULL))),
    ADD CHECK (target_kind <> 'chat_id' OR status IN ('needs_invite', 'already_member', 'left')),
    ADD CHECK (status <> 'needs_invite' OR target_kind = 'chat_id');

DROP INDEX telegram_join_targets_chat_id_key;
CREATE UNIQUE INDEX telegram_join_targets_chat_id_key ON telegram_join_targets (chat_id)
    WHERE chat_id IS NOT NULL AND status NOT IN ('already_member', 'left', 'needs_invite');

-- A private invitation may reveal its peer only after Telegram confirms the join.
-- Retire the linkless entry in the same statement that records the resolved link.
CREATE FUNCTION retire_linkless_target() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM telegram_join_targets WHERE target_kind = 'chat_id' AND target_value = NEW.chat_id::text;
    RETURN NULL;
END;
$$;
CREATE TRIGGER retire_linkless_target AFTER INSERT OR UPDATE OF chat_id, status ON telegram_join_targets
    FOR EACH ROW WHEN (NEW.target_kind <> 'chat_id' AND NEW.chat_id IS NOT NULL AND NEW.status NOT IN ('left', 'failed'))
    EXECUTE FUNCTION retire_linkless_target();
