// @ts-check
import { transaction } from '../../../../db/pool.js';
import { captureBatch } from '../../../../config/database.js';
import { WriteBatch } from './write-batch.ts';
import { storeSnapshots, storeEvidence } from './capture-statements.ts';
import { failure } from '../../../../errors.js';

// History lacks pts. Only a strictly newer version may change an existing edit.
/** @param {string} date @param {string} pts */
function newerEdit(date, pts) {
  return `(coalesce((message_details->>'unmatchedEdit')::timestamptz,
    (message_details->>'editedAt')::timestamptz, '-infinity'), coalesce((message_details->>'editPts')::int,0))
    < (${date}::text::timestamptz, coalesce(${pts}::int,0))`;
}

/** @import { IncomingMessage } from '../../domain/message.ts' */
/** @import { RuleMatch } from '../../../rules/domain/rule.ts' */
/** @typedef {{ message: IncomingMessage; payload: string; reasons: string | null }} Observation */

/** @param {IncomingMessage} message @param {RuleMatch[]} matches @returns {Observation | undefined} */
function prepare(message, matches) {
  const { account, chatId, messageId, senderId, sentAt, details } = message;
  if (details?.protectedContent || details?.ttlSeconds || details?.media?.ttlSeconds) return;
  const identity = { account, chat_id: chatId, message_id: messageId, sender_id: senderId, sent_at: sentAt };
  if (matches.length) {
    return { message, payload: JSON.stringify({ ...identity, body: message.text, details }), reasons: JSON.stringify(matches) };
  }
  const discussion = details?.discussion;
  const hasDiscussion = discussion != null && typeof discussion === 'object' && !Array.isArray(discussion);
  const edited = message.liveEdit && details?.editedAt;
  if (!edited && !hasDiscussion) return;
  return { message, reasons: null, payload: JSON.stringify({ ...identity,
    discussion: hasDiscussion ? discussion : null, edited: edited || null, pts: details?.editPts }) };
}

/** @param {import('pg').PoolClient | import('pg').Pool} client @param {string[]} payloads */
async function enrichExisting(client, payloads) {
  // An unmatched edit only records a watermark. Discussion metadata can still
  // arrive independently, even if the body or sender no longer matches.
  const acceptsEdit = `i.edited IS NOT NULL AND c.sent_at = i.sent_at AND c.sender_id IS NOT DISTINCT FROM i.sender_id
    AND ${newerEdit('i.edited', 'i.pts')}`;
  await client.query(`
    WITH incoming AS (
      SELECT r.* FROM unnest($1::jsonb[]) AS source(data)
      CROSS JOIN LATERAL jsonb_to_record(data) AS r(
        account text, chat_id bigint, message_id bigint, sender_id bigint, sent_at timestamptz,
        discussion jsonb, edited text, pts integer
      )
    )
    UPDATE captured_messages c SET message_details = coalesce(c.message_details, '{}')
      || CASE WHEN ${acceptsEdit}
         THEN jsonb_build_object('unmatchedEdit', i.edited, 'editPts', i.pts) ELSE '{}'::jsonb END
      || CASE WHEN i.discussion IS NOT NULL THEN jsonb_build_object('discussion', i.discussion) ELSE '{}'::jsonb END
    FROM incoming i
    WHERE c.account = i.account AND c.chat_id = i.chat_id AND c.message_id = i.message_id
      AND ((i.discussion IS NOT NULL AND c.message_details->'discussion' IS DISTINCT FROM i.discussion)
        OR (${acceptsEdit}))`, [payloads]);
}

/** @param {import('pg').PoolClient} client @param {IncomingMessage} message
 * @param {{id:string, same_snapshot:boolean}} snapshot */
async function acceptsEvidence(client, message, { id, same_snapshot }) {
  if (same_snapshot && message.details?.editedAt) {
    await client.query(`UPDATE captured_messages SET message_details=(coalesce(message_details,'{}') - 'unmatchedEdit') ||
      jsonb_build_object('editedAt',$2::text,'editPts',$3::int) WHERE id=$1 AND sent_at=$4 AND
      ${newerEdit('$2', '$3')}`, [id, message.details.editedAt, message.details.editPts, message.sentAt]);
  }
  if (!same_snapshot) {
    // The upsert holds the row lock. Older history must never undo a newer live edit.
    const editedAt = message.details?.editedAt;
    if (!editedAt) return false;
    const newer = await client.query(`SELECT id FROM captured_messages WHERE id=$1
      AND sender_id IS NOT DISTINCT FROM $2::bigint AND sent_at=$3
      AND ${newerEdit('$4', '$5')}`, [id, message.senderId, message.sentAt, editedAt, message.details?.editPts]);
    if (!newer.rowCount) return false;
    await client.query(`INSERT INTO match_originals(capture_id,body,reasons)
      SELECT id,body,(SELECT jsonb_agg(m) FROM message_matches m WHERE captured_message_id=$1)
      FROM captured_messages WHERE id=$1 ON CONFLICT DO NOTHING`, [id]);
    await client.query('DELETE FROM message_matches WHERE captured_message_id=$1', [id]);
    await client.query(`UPDATE captured_messages SET body=$2,priority=0,
      message_details=(coalesce(message_details,'{}') - 'unmatchedEdit' - 'editPts') || $3::jsonb WHERE id=$1`, [id, message.text, JSON.stringify(message.details)]);
  }
  return true;
}

/** @param {import('pg').Pool} pool @param {Observation[]} batch */
async function store(pool, batch) {
  const matched = batch.filter(item => item.reasons !== null);
  const updates = batch.filter(item => item.reasons === null).map(item => item.payload);
  if (!matched.length) return enrichExisting(pool, updates);
  await transaction(pool, async client => {
    if (updates.length) await enrichExisting(client, updates);
    const snapshots = await storeSnapshots(client, matched.map(item => item.payload));
    if (snapshots.length !== matched.length) throw failure('INTERNAL');
    const evidence = [];
    for (const snapshot of snapshots) {
      const item = matched[snapshot.slot];
      if (!item?.reasons) throw failure('INTERNAL');
      if (await acceptsEvidence(client, item.message, snapshot)) {
        evidence.push({ id: snapshot.id, reasons: item.reasons });
      }
    }
    await storeEvidence(client, evidence);
  });
}

/** @param {import('pg').Pool} pool @param {import('../../application/write-load.ts').WriteLoad} [load] */
export function createMatchWriter(pool, load) {
  const writer = new WriteBatch(captureBatch, /** @param {Observation[]} rows */ rows => store(pool, rows), load);
  /** @param {IncomingMessage} message @param {RuleMatch[]} matches */
  return async function saveMessage(message, matches) {
    // An already fetched page must finish in order. Avoid allocating another
    // serialized copy of its contents while the previous writes are stalled.
    while (load?.paused) await load.wait();
    const item = prepare(message, matches);
    if (!item) return;
    const key = JSON.stringify([message.account, message.chatId, message.messageId]);
    await writer.add(item, { key, bytes: Buffer.byteLength(item.payload) + Buffer.byteLength(item.reasons ?? '') });
  };
}

/** @param {import('pg').Pool} pool @param {IncomingMessage} message @param {RuleMatch[]} matches */
export async function saveMatches(pool, message, matches) {
  const item = prepare(message, matches);
  if (item) await store(pool, [item]);
}
