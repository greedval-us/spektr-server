import { clearance } from './join-clearance.js';

// Alias t is the assigned target. An older scan or a replacement identity proves nothing.
export const missingMembership = `t.status IN ('joined','already_member') AND t.chat_id IS NOT NULL
  AND EXISTS (SELECT FROM telegram_membership_snapshots s JOIN telegram_accounts a USING(account,telegram_user_id)
    WHERE s.account=t.account AND s.scan_started_at>coalesce(t.membership_observed_at,t.created_at)
      AND NOT EXISTS (SELECT FROM telegram_memberships m WHERE m.account=t.account AND m.chat_id=t.chat_id))`;

// Both the Telegram reader and diagnostics must use the same preview policy.
// Aliases t and a are the assigned target and the current Telegram identity.
export const previewAllowed = `t.target_kind IN ('username','invite_hash') AND t.chat_id IS NOT NULL
  AND (t.status='failed' OR (t.status='joining' AND t.join_failures>0))
  AND NOT t.approval_check_failed AND t.approval_requested_at IS NULL
  AND NOT EXISTS (SELECT FROM telegram_join_targets pending
    WHERE pending.account=t.account AND pending.chat_id=t.chat_id AND pending.status='awaiting_approval')
  AND NOT EXISTS (SELECT FROM telegram_join_targets conflict
    WHERE conflict.account=t.account AND conflict.chat_id=t.chat_id AND conflict.status IN ('joined','already_member'))
  AND NOT EXISTS (SELECT FROM telegram_reply_archives x
    WHERE x.telegram_user_id=a.telegram_user_id AND x.chat_id=t.chat_id)
  AND ${clearance}`;

export const unconfirmedApproval = `t.status='awaiting_approval' AND NOT EXISTS (
  SELECT FROM telegram_membership_snapshots s JOIN telegram_memberships m USING(account)
  WHERE s.account=t.account AND s.telegram_user_id=a.telegram_user_id AND m.chat_id=t.chat_id
    AND s.scan_started_at>=coalesce(t.approval_requested_at,t.created_at)
)`;

const chatKeys = {
  all: 'SELECT DISTINCT telegram_user_id, chat_id FROM telegram_deferred_replies',
  source: 'SELECT $2::bigint AS telegram_user_id, $3::bigint AS chat_id',
  user: 'SELECT DISTINCT telegram_user_id, chat_id FROM telegram_deferred_replies WHERE telegram_user_id=$2',
  accounts: `SELECT DISTINCT telegram_user_id, chat_id FROM telegram_deferred_replies
    JOIN telegram_accounts USING(telegram_user_id) WHERE account=ANY($1::text[])`,
};

// Resolve access once per identity and chat. Retry timestamps remain intact while
// suspended and must never become a proxy for a post's publication time.
export function replyAccess(scope: keyof typeof chatKeys) {
  return `reply_access AS MATERIALIZED (
  SELECT keys.telegram_user_id, keys.chat_id, m.chat_id IS NOT NULL AS member,
    EXISTS (SELECT FROM telegram_join_targets t WHERE t.account=a.account
      AND t.chat_id=keys.chat_id AND ${missingMembership}) AS membership_missing,
    CASE
      WHEN x.chat_id IS NOT NULL THEN 'archived'
      WHEN EXISTS (SELECT FROM telegram_join_targets t WHERE t.account=a.account
        AND t.chat_id=keys.chat_id AND ${unconfirmedApproval}) THEN 'awaiting_approval'
      WHEN m.chat_id IS NULL AND NOT EXISTS (SELECT FROM telegram_join_targets t
        WHERE t.account=a.account AND t.chat_id=keys.chat_id AND ${previewAllowed}) THEN 'unavailable'
      WHEN c.paused OR o.mode='off' THEN 'paused'
      ELSE 'active'
    END AS access
  FROM (${chatKeys[scope]}) keys
  LEFT JOIN telegram_accounts a USING(telegram_user_id)
  LEFT JOIN telegram_membership_snapshots s USING(account,telegram_user_id)
  LEFT JOIN telegram_memberships m ON m.account=s.account AND m.chat_id=keys.chat_id
  LEFT JOIN telegram_reply_archives x ON x.telegram_user_id=keys.telegram_user_id AND x.chat_id=keys.chat_id
  LEFT JOIN telegram_source_modes o ON o.account=a.account AND o.telegram_user_id=keys.telegram_user_id AND o.chat_id=keys.chat_id
  LEFT JOIN chat_capture_settings c ON c.account=a.account AND c.telegram_user_id=keys.telegram_user_id AND c.chat_id=keys.chat_id
)`;
}
