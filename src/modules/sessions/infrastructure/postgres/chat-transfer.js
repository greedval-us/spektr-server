import { targetStatus } from '../../../../contracts/targets.js';
import { lockSql } from '../../../../db/lock-keys.js';
import { failure } from '../../../../errors.js';
import { planTransfer } from '../../application/chat-transfer.js';

export async function lockTransferTargets(client, ids, names) {
  const known = await client.query(`SELECT * FROM telegram_join_targets
    WHERE chat_id = ANY($1::bigint[]) OR (target_kind = 'username' AND target_value = ANY($2::text[]))
    ORDER BY id FOR UPDATE`, [ids, names]);
  // A worker may have released its row lock to talk to Telegram. It retains this
  // advisory lock through the write of the result, including on another account.
  if (known.rowCount) {
    const busy = await client.query(`SELECT 1 FROM unnest($1::bigint[]) ids(id)
      WHERE NOT pg_try_advisory_xact_lock(${lockSql.targetId})
      LIMIT 1`, [known.rows.map(row => row.id)]);
    if (busy.rowCount) throw failure('ABORTED');
  }
  return known.rows;
}

// Batch only independent peers. An alias, a reused name, another membership or
// an active reservation requires the full per-chat ownership check.
function simpleTransfers(chats, known, shared) {
  const byPeer = Map.groupBy(known, row => row.chat_id);
  const names = new Map(known.filter(row => row.target_kind === 'username').map(row => [row.target_value, row]));
  const incoming = Map.groupBy(chats, chat => chat.username);
  const batch = [];
  for (const chat of chats) {
    const { chat_id, username, title } = chat;
    if (shared.has(chat_id) || (username && incoming.get(username).length > 1)) continue;
    const candidates = byPeer.get(chat_id) ?? [];
    const [target] = candidates;
    if (candidates.length > 1 || (target && (target.status !== targetStatus.left || target.account))) continue;
    if (names.has(username) && names.get(username) !== target) continue;
    const plan = planTransfer(chat, candidates, false);
    if (target && (plan.tryUsername || !plan.row)) continue;
    const kind = target?.target_kind ?? (username ? 'username' : 'chat_id');
    const value = target?.target_value ?? username ?? chat_id;
    batch.push({ id: target?.id, chat_id, title, kind, value, status: kind === 'chat_id' ? 'needs_invite' : 'pending' });
  }
  return batch;
}

export async function transferIndependentChats(client, chats, counts) {
  if (!chats.length) return [];
  const ids = chats.map(chat => chat.chat_id);
  const known = await lockTransferTargets(client, ids, chats.map(chat => chat.username).filter(Boolean));
  const { rows } = await client.query('SELECT DISTINCT chat_id FROM telegram_memberships WHERE chat_id = ANY($1::bigint[])', [ids]);
  const batch = simpleTransfers(chats, known, new Set(rows.map(row => row.chat_id)));
  if (!batch.length) return chats;
  const transferred = await client.query(`
    WITH batch AS (
      SELECT * FROM jsonb_to_recordset($1::jsonb)
        AS b(id bigint, chat_id bigint, title text, kind text, value text, status text)
    ), restored AS (
      UPDATE telegram_join_targets t SET status = b.status, title = b.title, membership_observed_at = NULL,
        recheck_membership = false, next_join_at = now(), join_failures = 0
      FROM batch b WHERE t.id = b.id RETURNING t.chat_id, t.status
    ), added AS (
      INSERT INTO telegram_join_targets (target_kind, target_value, chat_id, title, status)
      SELECT kind, value, chat_id, title, status FROM batch WHERE id IS NULL
      ON CONFLICT DO NOTHING RETURNING chat_id, status
    )
    SELECT * FROM restored UNION ALL SELECT * FROM added`, [JSON.stringify(batch)]);
  const done = new Set();
  for (const row of transferred.rows) {
    done.add(row.chat_id);
    if (row.status === targetStatus.needsInvite) counts.needsInviteCount++;
    else counts.queuedCount++;
  }
  // If another import won a unique key race, re-read it under lock as usual.
  return chats.filter(chat => !done.has(chat.chat_id));
}
