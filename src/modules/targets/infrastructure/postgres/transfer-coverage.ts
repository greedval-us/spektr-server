import type { PoolClient } from 'pg';
import { isCovered, isScheduled, targetStatus } from '../../../../contracts/targets.js';
import { failure } from '../../../../errors.js';
import { planTransfer, type TransferChat, type TransferTarget, type TransferPlan } from '../../domain/transfer.ts';
import type { TransferCoverage, TransferCounts, TransferRequest } from '../../ports/transfer.ts';
import { lockTransferTargets, transferIndependentChats } from './transfer-batch.ts';
import { coverTarget, reopenDepartedTarget } from './target-coverage.ts';

type Connection = Pick<PoolClient, 'query'>;
type Names = TransferRequest['sessionNames'];
type Count = keyof TransferCounts;

async function updatedTarget(client: Connection, sql: string, values: unknown[]): Promise<TransferTarget> {
  const { rows: [row] } = await client.query<TransferTarget>(sql, values);
  if (!row) throw failure('ABORTED');
  return row;
}

async function recordCoverage(client: Connection, row: TransferTarget, chatId: string, sessionNames: Names): Promise<Count> {
  const observed = await coverTarget(client, row, { chatId, sessionNames });
  if (observed) return 'coveredCount';
  return row.status === targetStatus.needsInvite ? 'needsInviteCount' : 'queuedCount';
}

async function prepareCandidates(client: Connection, chatId: string, known: TransferTarget[], sessionNames: Names) {
  const candidates = [];
  let linklessOwner;
  for (let row of known) {
    if (row.chat_id && row.chat_id !== chatId) continue;
    const knewChat = Boolean(row.chat_id);
    const saved = sessionNames === null || (row.account !== null && sessionNames.includes(row.account));
    if (isCovered(row.status) && saved) {
      row = { ...row, ...await reopenDepartedTarget(client, row) };
      if (isCovered(row.status)) {
        if (row.target_kind !== 'chat_id') return { covered: true };
        linklessOwner = row;
      }
    }
    if (row.status === targetStatus.failed || (row.account && !saved) || (knewChat && !row.chat_id)) {
      // Preserve references from obsolete registrations and completed attempts without reserving the peer.
      row = await updatedTarget(client, `UPDATE telegram_join_targets SET account = NULL, status = 'left', chat_id = $2,
        recheck_membership = false WHERE id = $1 RETURNING *`, [row.id, chatId]);
    }
    candidates.push(row);
  }
  return { candidates, linklessOwner };
}

async function resolveTransferTarget(client: Connection, chat: TransferChat, plan: TransferPlan) {
  const { chat_id: chatId, title, username } = chat;
  if (plan.tryUsername) {
    const row = await updatedTarget(client, `INSERT INTO telegram_join_targets (target_kind, target_value)
      VALUES ('username', $1) ON CONFLICT (target_kind, target_value) DO UPDATE
      SET target_value = EXCLUDED.target_value RETURNING *`, [username]);
    if (!row.chat_id || row.chat_id === chatId) return row;
  }
  if (plan.row) return plan.row;
  return updatedTarget(client, `INSERT INTO telegram_join_targets (target_kind, target_value, chat_id, title, status)
    VALUES ('chat_id', $1::bigint::text, $1, $2, 'needs_invite') RETURNING *`, [chatId, title]);
}

async function applyTransfer(client: Connection, row: TransferTarget, { chat_id: chatId, title }: TransferChat,
  linklessOwner: TransferTarget | undefined, sessionNames: Names): Promise<Count> {
  if (linklessOwner) {
    if (row.target_kind !== 'chat_id') {
      await client.query(`UPDATE telegram_join_targets SET account = $2, status = 'already_member', chat_id = $3,
        membership_observed_at = $4, recheck_membership = false, join_failures = 0 WHERE id = $1`,
      [row.id, linklessOwner.account, chatId, linklessOwner.membership_observed_at ?? linklessOwner.created_at]);
    }
    return 'coveredCount';
  }
  if (row.target_kind === 'chat_id' || !isScheduled(row.status)) {
    const status = row.target_kind === 'chat_id' ? targetStatus.needsInvite : targetStatus.pending;
    row = await updatedTarget(client, `UPDATE telegram_join_targets SET account = NULL, status = $2, chat_id = $3,
      title = $4, membership_observed_at = NULL, recheck_membership = false, next_join_at = now(), join_failures = 0
      WHERE id = $1 RETURNING *`, [row.id, status, chatId, title]);
  } else if (!row.chat_id) {
    row = await updatedTarget(client, 'UPDATE telegram_join_targets SET chat_id = $2 WHERE id = $1 RETURNING *',
      [row.id, chatId]);
  }
  return recordCoverage(client, row, chatId, sessionNames);
}

async function transferChat(client: Connection, chat: TransferChat, sessionNames: Names): Promise<Count> {
  const known = await lockTransferTargets(client, [chat]);
  const prepared = await prepareCandidates(client, chat.chat_id, known, sessionNames);
  if ('covered' in prepared) return 'coveredCount';
  const publicNameTaken = known.some(row => row.target_kind === 'username' && row.target_value === chat.username &&
    row.chat_id && row.chat_id !== chat.chat_id);
  const plan = planTransfer(chat, prepared.candidates, publicNameTaken);
  const row = await resolveTransferTarget(client, chat, plan);
  return applyTransfer(client, row, chat, prepared.linklessOwner, sessionNames);
}

export const transferCoverage: TransferCoverage<Connection> = async (client, { chats, detachedIds, sessionNames }) => {
  const counts = { queuedCount: 0, coveredCount: 0, needsInviteCount: 0 };
  const remaining = await transferIndependentChats(client, [...chats], counts, sessionNames);
  for (const chat of remaining) counts[await transferChat(client, chat, sessionNames)]++;
  if (!detachedIds.length) return counts;
  // A previously unresolved @username may already have been matched to its
  // chat above. Count and reconcile only the remaining independent references.
  const unresolved = await client.query<TransferTarget>(`SELECT * FROM telegram_join_targets
    WHERE id = ANY($1::bigint[]) AND chat_id IS NULL`, [detachedIds]);
  for (const row of unresolved.rows) counts[await recordCoverage(client, row, '', sessionNames)]++;
  return counts;
};
