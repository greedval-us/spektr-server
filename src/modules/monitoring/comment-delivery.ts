import type { Pool } from 'pg';
import type { SessionHealth } from '../sessions/domain/session-health.ts';

const startedAt = new Date(performance.timeOrigin);
type Miss = { session: string; channel: string; sent: number; late30m: boolean };
type Window = {
  count: number; onTime: number; within5m: number; activeThreads: number; maximumMs: number;
  partial: boolean; fromAt: Date; untilAt: Date; misses: Miss[] | null;
};

// Recompute from the first detection of every saved comment, including delayed
// arrivals in older threads. Only the diagnostic sample is bounded. Excess misses
// and connections with no surviving evidence are counted as unknown.
export async function publicationWindow(pool: Pool, since = startedAt) {
  const {rows: [row]} = await pool.query<Window>(`
    WITH period AS (
      SELECT greatest(now()-interval '90 minutes',$1::timestamptz) AS "fromAt",
        now()-interval '30 minutes' AS "untilAt", $1::timestamptz>now()-interval '90 minutes' AS partial
    ), published AS (
      SELECT message_details->>'sessionUserId' AS session, message_details#>>'{discussion,channelId}' AS channel,
        message_details#>>'{discussion,postId}' AS post, sent_at, first_detected_at-sent_at AS delay
      FROM captured_messages CROSS JOIN period
      WHERE first_detected_at BETWEEN "fromAt" AND now() AND sent_at BETWEEN "fromAt" AND "untilAt"
        AND sent_at<=first_detected_at AND jsonb_typeof(message_details->'discussion')='object'
    )
    SELECT period.*,totals.*, (
      SELECT jsonb_agg(m) FROM (
        SELECT session,channel,extract(epoch FROM sent_at)*1000 AS sent,delay>interval '30 minutes' AS "late30m"
        FROM published WHERE delay>interval '5 minutes' ORDER BY delay DESC LIMIT 12000
      ) m
    ) AS misses FROM period CROSS JOIN (
      SELECT count(*)::int AS count,
        count(*) FILTER (WHERE delay<=interval '5 minutes')::int AS "within5m",
        count(*) FILTER (WHERE delay<=interval '30 minutes')::int AS "onTime",
        count(DISTINCT (channel,post)) FILTER (WHERE channel IS NOT NULL AND post IS NOT NULL)::int AS "activeThreads",
        coalesce(max(extract(epoch FROM delay)*1000),0)::float8 AS "maximumMs"
      FROM published
    ) totals`, [since]);
  if (!row) return;
  const { misses, fromAt, untilAt, within5m, ...totals } = row;
  return (sessions: ReadonlyMap<string, SessionHealth>) => {
    const late5m = { waiting: 0, unchecked: 0, unknown: totals.count - within5m };
    const late30m = { waiting: 0, unchecked: 0, unknown: totals.count - totals.onTime };
    for (const miss of misses ?? []) {
      const health = sessions.get(miss.session);
      if (!health) continue;
      const record = (evidence: typeof late5m, deadline: number) => {
        const reason = health.delayEvidence(miss.channel, miss.sent, deadline);
        if (reason !== 'unknown') { evidence[reason]++; evidence.unknown--; }
      };
      record(late5m, 300000);
      if (miss.late30m) record(late30m, 1800000);
    }
    return { ...totals, late5m, late30m, fromAt: fromAt < untilAt ? fromAt.toISOString() : '', untilAt: untilAt.toISOString() };
  };
}
