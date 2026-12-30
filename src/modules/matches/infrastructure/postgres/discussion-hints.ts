import type { Pool } from 'pg';
import { lockSql } from '../../../../db/lock-keys.js';
import { transaction } from '../../../../db/pool.js';
import { isNegativeId, isPositiveId } from '../../../../validation.js';
import { CommentWindow } from '../../domain/comment-window.ts';
import { isTelegramMessageId } from '../../domain/message.ts';
import type { DiscussionActivity, DiscussionCheck, DiscussionHint, DiscussionRoot } from '../../ports/history.ts';

const hourMs = 3_600_000;
const weekHours = 24 * CommentWindow.days;
const maxChannels = 1024;
const maxRoots = 32;
type Bucket = DiscussionActivity & { hour: number };
type Stored = Omit<DiscussionCheck, 'topId' | 'durationMs' | 'rpcMs'> & {
  roots: DiscussionRoot[]; activity: Bucket[];
  topId: number | null; durationMs: number | null; rpcMs: number | null;
};
const totals = (): DiscussionActivity => ({ requests: 0, comments: 0, checks: 0, empty: 0 });
const fields = `channel_id::text AS "channelId", group_id::text AS "groupId", position_id AS cursor,
  top_id AS "topId", duration_ms AS "durationMs", rpc_ms AS "rpcMs",
  (extract(epoch FROM checked_at)*1000)::float8 AS "checkedAt",
  (extract(epoch FROM next_at)*1000)::float8 AS "nextAt", requests, comments, roots, activity`;

// Only persist identifiers and publication times, never peer objects, message
// text, access hashes, or earlier conclusions about access and protection.
function recentRoots(rows: readonly DiscussionRoot[], now: number) {
  const roots = new Map<number, DiscussionRoot>();
  const second = Math.floor(now / 1000);
  for (const { rootId, postId, postDate } of rows) {
    if (isTelegramMessageId(rootId) && isTelegramMessageId(postId) &&
        CommentWindow.open(postDate, second) && postDate <= second) {
      roots.set(rootId, { rootId, postId, postDate });
    }
  }
  return [...roots.values()].sort((a, b) => b.postDate - a.postDate || b.rootId - a.rootId).slice(0, maxRoots);
}

function add(total: DiscussionActivity, part: DiscussionActivity) {
  total.requests += part.requests;
  total.comments += part.comments;
  total.checks += part.checks;
  total.empty += part.empty;
  if (part.durationMs !== undefined) {
    total.durationMs = (total.durationMs ?? 0) + part.durationMs;
    total.timedChecks = (total.timedChecks ?? 0) + (part.timedChecks ?? part.checks);
  }
  if (part.rpcMs !== undefined) {
    total.rpcMs = (total.rpcMs ?? 0) + part.rpcMs;
    total.timedRequests = (total.timedRequests ?? 0) + (part.timedRequests ?? part.requests);
  }
}

function summarize({ activity, topId, durationMs, rpcMs, ...row }: Stored, now: number): DiscussionHint {
  const current = Math.floor(now / hourMs);
  const day = totals(), week = totals();
  const hours = Array<number>(24).fill(0);
  for (const bucket of activity) {
    const age = current - bucket.hour;
    if (age < 0 || age >= weekHours) continue;
    if (age < 24) add(day, bucket);
    add(week, bucket);
    const index = bucket.hour % 24;
    hours[index] = hours[index]! + bucket.comments;
  }
  return { ...row, roots: recentRoots(row.roots, now), day, week, hours,
    ...(topId !== null && { topId }), ...(durationMs !== null && { durationMs }), ...(rpcMs !== null && { rpcMs }) };
}

function merge(previous: Stored | undefined, check: DiscussionCheck, now: number): Stored {
  const { channelId, groupId, cursor, checkedAt, nextAt, requests, comments } = check;
  const same = previous?.groupId === groupId ? previous : undefined;
  const hour = Math.floor(checkedAt / hourMs);
  const activity = (same?.activity ?? []).filter(row => row.hour > hour - weekHours);
  let bucket = activity.at(-1);
  if (bucket?.hour !== hour) {
    bucket = { hour, ...totals() };
    activity.push(bucket);
  }
  add(bucket, { requests, comments, checks: 1, empty: Number(!comments),
    ...(check.durationMs !== undefined && { durationMs: check.durationMs }),
    ...(check.rpcMs !== undefined && { rpcMs: check.rpcMs }) });
  const roots = recentRoots([...(same?.roots ?? []), ...(check.roots ?? [])], now);
  return { channelId, groupId, cursor: Math.max(same?.cursor ?? 0, cursor), checkedAt, nextAt, requests, comments, roots, activity,
    topId: check.topId ?? null, durationMs: check.durationMs ?? null, rpcMs: check.rpcMs ?? null };
}

export function discussionHints(pool: Pool) {
  return {
    async previousGroups(userId: string) {
      if (!isPositiveId(userId)) throw new TypeError('Invalid discussion cache identity');
      // Before the first 038 observation, a unique group with actual progress
      // can suggest a lookup. Migrating or guessing a cursor is never needed.
      const { rows } = await pool.query<{ channel: string; linked: string }>(
        `SELECT channel_id::text AS channel, min(group_id)::text AS linked
         FROM telegram_discussion_cursors WHERE telegram_user_id=$1
         GROUP BY channel_id HAVING count(*)=1 AND max(cursor)>0 AND min(group_id)<>channel_id
         ORDER BY channel_id LIMIT $2`, [userId, maxChannels]);
      return new Map(rows.map(row => [row.channel, row.linked]));
    },

    async loadHints(userId: string) {
      if (!isPositiveId(userId)) throw new TypeError('Invalid discussion cache identity');
      const now = Date.now();
      const { rows } = await pool.query<Stored>(`SELECT ${fields} FROM telegram_discussion_hints
        WHERE telegram_user_id=$1 AND checked_at > $2 AND checked_at <= $3
        ORDER BY checked_at DESC, channel_id LIMIT $4`,
      [userId, new Date(now - weekHours * hourMs), new Date(now), maxChannels]);
      return new Map(rows.map(row => [row.channelId, summarize(row, now)]));
    },

    async saveHints(userId: string, checks: readonly DiscussionCheck[]) {
      if (!isPositiveId(userId)) throw new TypeError('Invalid discussion cache identity');
      if (!checks.length) return;
      const now = Date.now();
      const cutoff = now - weekHours * hourMs;
      const batch = checks.filter(row => row.checkedAt > cutoff && row.checkedAt <= now)
        .sort((a, b) => a.checkedAt - b.checkedAt);
      if (!batch.length) return;
      for (const row of batch) {
        if (!isNegativeId(row.channelId) || !isNegativeId(row.groupId) || row.groupId === row.channelId ||
            !Number.isSafeInteger(row.checkedAt) || !Number.isSafeInteger(row.nextAt) || row.nextAt < 0 ||
            (row.topId !== undefined && !isTelegramMessageId(row.topId)) ||
            ![row.cursor, row.requests, row.comments, row.durationMs ?? 0, row.rpcMs ?? 0]
              .every(n => n === 0 || isTelegramMessageId(n))) {
          throw new TypeError('Invalid discussion check');
        }
      }
      await transaction(pool, async client => {
        // Serialize the per-identity merge, including first insert and eviction.
        // No Telegram I/O or cursor writes participate in this transaction.
        await client.query(`SELECT pg_advisory_xact_lock(${lockSql.key})`, [`:spektr-discussion-hints:${userId}`]);
        const ids = [...new Set(batch.map(row => row.channelId))];
        const { rows } = await client.query<Stored>(`SELECT ${fields} FROM telegram_discussion_hints
          WHERE telegram_user_id=$1 AND channel_id=ANY($2::bigint[]) AND checked_at > $3`,
        [userId, ids, new Date(cutoff)]);
        const latest = new Map(rows.map(row => [row.channelId, row]));
        const changed = new Map<string, Stored>();
        for (const check of batch) {
          const previous = latest.get(check.channelId);
          if (previous && previous.checkedAt >= check.checkedAt) continue;
          const updated = merge(previous, check, now);
          latest.set(check.channelId, updated);
          changed.set(check.channelId, updated);
        }
        if (changed.size) await client.query(`INSERT INTO telegram_discussion_hints
          (telegram_user_id, channel_id, group_id, position_id, checked_at, next_at, requests, comments, roots, activity,
            top_id, duration_ms, rpc_ms)
          SELECT $1, "channelId", "groupId", "cursor", to_timestamp("checkedAt"/1000.0),
            to_timestamp("nextAt"/1000.0), requests, comments, roots, activity, "topId", "durationMs", "rpcMs"
          FROM jsonb_to_recordset($2::jsonb) AS i("channelId" bigint, "groupId" bigint,
            "cursor" integer, "checkedAt" bigint, "nextAt" bigint, requests integer, comments integer, roots jsonb, activity jsonb,
            "topId" integer, "durationMs" integer, "rpcMs" integer)
          ON CONFLICT (telegram_user_id,channel_id) DO UPDATE SET group_id=excluded.group_id,
            position_id=excluded.position_id, checked_at=excluded.checked_at, next_at=excluded.next_at,
            top_id=excluded.top_id, duration_ms=excluded.duration_ms, rpc_ms=excluded.rpc_ms,
            requests=excluded.requests, comments=excluded.comments, roots=excluded.roots, activity=excluded.activity`,
        [userId, JSON.stringify([...changed.values()])]);
        await client.query(`DELETE FROM telegram_discussion_hints WHERE telegram_user_id=$1 AND
          (checked_at <= $2 OR channel_id IN (SELECT channel_id FROM telegram_discussion_hints
            WHERE telegram_user_id=$1 ORDER BY checked_at DESC, channel_id OFFSET $3))`,
        [userId, new Date(cutoff), maxChannels]);
      });
    },
  };
}
