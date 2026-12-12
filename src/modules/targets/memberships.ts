import type { PoolClient } from 'pg';
import { coverLinklessTargets } from './infrastructure/postgres/linkless-targets.js';
import { recheckImportedTargets } from './infrastructure/postgres/target-coverage.ts';

async function wakeApproved(client: PoolClient, accountName: string, userId: string) {
  // Wake the owner of an accepted request as soon as its new snapshot is
  // published. The worker serializes the result with removals and aliases.
  await client.query(`UPDATE telegram_join_targets t SET next_join_at = greatest(now(), a.join_blocked_until)
    FROM telegram_membership_snapshots s JOIN telegram_memberships m USING (account)
    JOIN telegram_accounts a ON a.account = s.account AND a.telegram_user_id = s.telegram_user_id
    WHERE t.account = $1 AND t.status = 'awaiting_approval' AND t.chat_id = m.chat_id
      AND s.account = t.account AND s.telegram_user_id = $2
      AND s.scan_started_at >= coalesce(t.approval_requested_at,t.created_at)`, [accountName, userId]);
}

// All three updates must see the membership snapshot in the publisher's transaction.
export async function applyMembershipSnapshot(client: PoolClient, accountName: string, userId: string) {
  await coverLinklessTargets(client, accountName, userId);
  await wakeApproved(client, accountName, userId);
  await recheckImportedTargets(client, accountName);
}
