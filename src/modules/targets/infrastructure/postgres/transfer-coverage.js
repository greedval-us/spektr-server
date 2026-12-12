import { targetStatus } from '../../../../contracts/targets.js';
import { isCovered, isScheduled, planTransfer } from '../../../sessions/application/chat-transfer.js';
import { lockTransferTargets, transferIndependentChats } from '../../../sessions/infrastructure/postgres/chat-transfer.js';
import { coverTarget, reopenDepartedTarget } from './target-coverage.js';

async function recordCoverage(client, row, chatId, sessionNames) {
  const observed = await coverTarget(client, row, { chatId, sessionNames });
  if (observed) return 'coveredCount';
  return row.status === targetStatus.needsInvite ? 'needsInviteCount' : 'queuedCount';
}

async function prepareCandidates(client, chatId, known, sessionNames) {
  const candidates = [];
  let linklessOwner;
  for (let row of known) {
    if (row.chat_id && row.chat_id !== chatId) continue;
    const knewChat = Boolean(row.chat_id);
    const saved = sessionNames === null || sessionNames.includes(row.account);
    if (isCovered(row) && saved) {
      row = await reopenDepartedTarget(client, row);
      if (isCovered(row)) {
        if (row.target_kind !== 'chat_id') return { covered: true };
        linklessOwner = row;
      }
    }
    if (row.status === targetStatus.failed || (row.account && !saved) || (knewChat && !row.chat_id)) {
      // Preserve references from obsolete registrations and completed attempts without reserving the peer.
      row = (await client.query(`UPDATE telegram_join_targets SET account = NULL, status = 'left', chat_id = $2,
        recheck_membership = false WHERE id = $1 RETURNING *`, [row.id, chatId])).rows[0];
    }
    candidates.push(row);
  }
  return { candidates, linklessOwner };
}

async function resolveTransferTarget(client, chat, plan) {
  const { chat_id: chatId, title, username } = chat;
  if (plan.tryUsername) {
    const row = (await client.query(`INSERT INTO telegram_join_targets (target_kind, target_value)
      VALUES ('username', $1) ON CONFLICT (target_kind, target_value) DO UPDATE
      SET target_value = EXCLUDED.target_value RETURNING *`, [username])).rows[0];
    if (!row.chat_id || row.chat_id === chatId) return row;
  }
  if (plan.row) return plan.row;
  const { rows } = await client.query(`INSERT INTO telegram_join_targets (target_kind, target_value, chat_id, title, status)
    VALUES ('chat_id', $1::bigint::text, $1, $2, 'needs_invite') RETURNING *`, [chatId, title]);
  return rows[0];
}

async function applyTransfer(client, row, { chat_id: chatId, title }, linklessOwner, sessionNames) {
  if (linklessOwner) {
    if (row.target_kind !== 'chat_id') {
      await client.query(`UPDATE telegram_join_targets SET account = $2, status = 'already_member', chat_id = $3,
        membership_observed_at = $4, recheck_membership = false, join_failures = 0 WHERE id = $1`,
      [row.id, linklessOwner.account, chatId, linklessOwner.membership_observed_at ?? linklessOwner.created_at]);
    }
    return 'coveredCount';
  }
  if (row.target_kind === 'chat_id' || !isScheduled(row)) {
    const status = row.target_kind === 'chat_id' ? targetStatus.needsInvite : targetStatus.pending;
    row = (await client.query(`UPDATE telegram_join_targets SET account = NULL, status = $2, chat_id = $3,
      title = $4, membership_observed_at = NULL, recheck_membership = false, next_join_at = now(), join_failures = 0
      WHERE id = $1 RETURNING *`, [row.id, status, chatId, title])).rows[0];
  } else if (!row.chat_id) {
    row = (await client.query('UPDATE telegram_join_targets SET chat_id = $2 WHERE id = $1 RETURNING *',
      [row.id, chatId])).rows[0];
  }
  return recordCoverage(client, row, chatId, sessionNames);
}

async function transferChat(client, chat, sessionNames) {
  const known = await lockTransferTargets(client, [chat.chat_id], [chat.username]);
  const prepared = await prepareCandidates(client, chat.chat_id, known, sessionNames);
  if (prepared.covered) return 'coveredCount';
  const publicNameTaken = known.some(row => row.target_kind === 'username' && row.target_value === chat.username &&
    row.chat_id && row.chat_id !== chat.chat_id);
  const plan = planTransfer(chat, prepared.candidates, publicNameTaken);
  const row = await resolveTransferTarget(client, chat, plan);
  return applyTransfer(client, row, chat, prepared.linklessOwner, sessionNames);
}

export async function transferCoverage(client, { chats, detachedIds, sessionNames }) {
  const counts = { queuedCount: 0, coveredCount: 0, needsInviteCount: 0 };
  const remaining = await transferIndependentChats(client, [...chats], counts);
  for (const chat of remaining) counts[await transferChat(client, chat, sessionNames)]++;
  if (!detachedIds.length) return counts;
  // A previously unresolved @username may already have been matched to its
  // chat above. Count and reconcile only the remaining independent references.
  const unresolved = await client.query(`SELECT * FROM telegram_join_targets
    WHERE id = ANY($1::bigint[]) AND chat_id IS NULL`, [detachedIds]);
  for (const row of unresolved.rows) counts[await recordCoverage(client, row, '', sessionNames)]++;
  return counts;
}
