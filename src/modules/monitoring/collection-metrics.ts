import { replyQueue, replySubtotals } from './reply-queue.ts';
import type { Pool } from 'pg';
import type { SessionHealth } from '../sessions/domain/session-health.ts';
import { CommentWindow } from '../matches/domain/comment-window.ts';
import { LatencyWindow, type Latency } from '../../shared/latency-window.ts';

// Weight time by connected milliseconds, checks by actual requests. A quiet
// account must not weigh as heavily as a busy one in the per-check average.
export function discussionCoverage(connections: ReadonlySet<SessionHealth>) {
  const totals = { total: 0, withoutCounters: 0, withoutNotifications: 0, unchecked3m: 0, unchecked5m: 0,
    unchecked10m: 0, unchecked15m: 0, checks: 0, discussionRequests: 0, cacheHits: 0, requests: 0, queuedRequests: 0,
    unchecked180s: 0, unchecked210s: 0, unchecked240s: 0, unchecked300s: 0, atRisk: 0,
    requests5m: 0, checks5m: 0, discussionRequests5m: 0, freshChecks5m: 0 };
  let busyMs = 0, windowMs = 0, queueMs = 0, observedSeconds = Infinity;
  let oldestUncheckedSeconds = 0, capacity = 0, sweepSeconds = 0;
  let capacityKnown = true, sweepKnown = true;
  const risks = new Set<string>();
  for (const connection of connections) {
    const sample = connection.discussionCoverage?.();
    if (!sample) continue;
    for (const key of Object.keys(totals) as (keyof typeof totals)[]) totals[key] += sample[key];
    observedSeconds = Math.min(observedSeconds, sample.observedSeconds);
    busyMs += sample.busyMs;
    windowMs += sample.windowMs;
    queueMs += sample.queueMs;
    if (sample.total) {
      oldestUncheckedSeconds = Math.max(oldestUncheckedSeconds, sample.oldestUncheckedSeconds ?? 0);
      if (sample.capacity === undefined) capacityKnown = false;
      else capacity += sample.capacity;
      if (sample.sweepSeconds === undefined) sweepKnown = false;
      else sweepSeconds = Math.max(sweepSeconds, sample.sweepSeconds);
      for (const risk of sample.risks) risks.add(risk);
    }
  }
  if (!Number.isFinite(observedSeconds)) return;
  return { ...totals, observedSeconds, risks: [...risks].sort(),
    ...(totals.total && { oldestUncheckedSeconds }),
    ...(totals.total && capacityKnown && { capacity }),
    ...(totals.total && sweepKnown && { sweepSeconds }),
    ...(totals.checks && { requestsPerCheck: totals.discussionRequests / totals.checks }),
    averageQueueMs: totals.requests ? queueMs / totals.requests : 0,
    queueBusyPercent: windowMs ? 100 * busyMs / windowMs : 0 };
}

// Compute the distribution in PostgreSQL. A busy day never transfers message
// bodies, identifiers or an unbounded list of timings to the application.
async function commentLatency(pool: Pool, minutes: number): Promise<Latency | undefined> {
  const {rows:[row]} = await pool.query<{ count:number; ranks:[number,number,number,number]; latest:Date }>(`
    SELECT count(*)::int AS count, max(first_detected_at) AS latest,
      percentile_disc(ARRAY[0.5,0.90,0.95,1]) WITHIN GROUP
        (ORDER BY round(extract(epoch FROM first_detected_at-sent_at)*1000)::int) AS ranks
    FROM captured_messages
    WHERE first_detected_at BETWEEN now()-$1 * interval '1 minute' AND now()
      AND jsonb_typeof(message_details->'discussion') = 'object'
      AND sent_at BETWEEN first_detected_at-interval '1 hour' AND first_detected_at`, [minutes]);
  if (!row?.count) return;
  const [p50Ms,p90Ms,p95Ms,maximumMs] = row.ranks;
  return { count:row.count, p50Ms, p90Ms, p95Ms, maximumMs, sampledAt:row.latest.toISOString() };
}

async function delayedChannels(pool: Pool) {
  const {rows:[counts]} = await pool.query<{delayed5m:number; delayed15m:number; delayed30m:number;
    measuredComments:number; onTimeComments:number; freshCount:number; freshOnTime:number;
    freshLatest:Date | null; freshRanks:[number,number,number] | null}>(`
    WITH totals AS (
      SELECT count(*)::int AS "measuredComments",
        count(*) FILTER (WHERE first_detected_at-sent_at <= interval '5 minutes')::int AS "onTimeComments",
        count(*) FILTER (WHERE sent_at >= now()-interval '1 hour')::int AS "freshCount",
        count(*) FILTER (WHERE sent_at >= now()-interval '1 hour'
          AND first_detected_at-sent_at <= interval '5 minutes')::int AS "freshOnTime",
        max(first_detected_at) FILTER (WHERE sent_at >= now()-interval '1 hour') AS "freshLatest",
        percentile_disc(ARRAY[0.95,0.99,1]) WITHIN GROUP
          (ORDER BY round(extract(epoch FROM first_detected_at-sent_at)*1000)::float8)
          FILTER (WHERE sent_at >= now()-interval '1 hour') AS "freshRanks"
      FROM captured_messages
      WHERE first_detected_at BETWEEN now()-interval '1 hour' AND now()
        AND jsonb_typeof(message_details->'discussion') = 'object' AND sent_at <= first_detected_at
    )
    SELECT totals.*, latest_counts.* FROM totals CROSS JOIN (
      SELECT count(*) FILTER (WHERE delay > interval '5 minutes')::int AS "delayed5m",
      count(*) FILTER (WHERE delay > interval '15 minutes')::int AS "delayed15m",
      count(*) FILTER (WHERE delay > interval '30 minutes')::int AS "delayed30m"
    FROM (
      SELECT DISTINCT ON (message_details#>>'{discussion,channelId}') first_detected_at-sent_at AS delay
      FROM captured_messages
      WHERE first_detected_at BETWEEN now()-interval '1 hour' AND now()
        AND jsonb_typeof(message_details->'discussion') = 'object'
        AND nullif(message_details#>>'{discussion,channelId}','') IS NOT NULL
        AND sent_at BETWEEN first_detected_at-interval '1 hour' AND first_detected_at
      ORDER BY message_details#>>'{discussion,channelId}', first_detected_at DESC, sent_at DESC, id DESC
    ) AS latest) AS latest_counts`);
  if (!counts) return;
  const { freshCount, freshOnTime, freshLatest, freshRanks, ...summary } = counts;
  if (!freshCount || !freshLatest || !freshRanks) return summary;
  const [p95Ms, p99Ms, maximumMs] = freshRanks;
  return { ...summary, freshComments: { count: freshCount, onTime: freshOnTime, p95Ms, p99Ms, maximumMs,
    sampledAt: freshLatest.toISOString() } };
}

export class BacklogTrend {
  readonly #samples: { at:number; count:number }[] = [];
  observe(count: number, now = Date.now()) {
    // Only compare adjacent monitoring periods. Reopening a closed dashboard
    // hours later must not produce an ETA from an obsolete reading.
    while (this.#samples.length && now - this.#samples[0]!.at > 360000) this.#samples.shift();
    const previous = this.#samples.findLast(sample => now - sample.at >= 300000);
    this.#samples.push({at:now,count});
    if (!previous) return {};
    const backlogDelta = count - previous.count;
    const seconds = (now - previous.at) / 1000;
    return { backlogDelta, ...(backlogDelta < 0 && count > 0 &&
      { recoverySeconds: Math.min(0xffffffff, Math.ceil(count * seconds / -backlogDelta)) }) };
  }
}

const sampleLimit = 12000;
export class CommentSamples {
  readonly #windows = new Map<string, LatencyWindow>();
  readonly #snapshots = new Map<string, ReturnType<LatencyWindow['snapshot']>>();

  observe(userId: string, channel: string, ms: number, at: number) {
    for (const key of [userId, userId + ':' + channel]) {
      const window = this.#windows.get(key) ?? new LatencyWindow(sampleLimit);
      window.add(ms,at);
      this.#snapshots.delete(key);
      this.#windows.set(key,window);
    }
  }

  read(userId: string, channel?: string) {
    const key = channel ? userId + ':' + channel : userId;
    if (!this.#snapshots.has(key)) this.#snapshots.set(key,this.#windows.get(key)?.snapshot());
    return this.#snapshots.get(key);
  }
}

// Read only the latest IDs. A burst cannot turn a monitoring refresh into a full scan.
export async function measureCollection(pool: Pool, day = () => commentLatency(pool,1440), trend?: BacklogTrend) {
  const samples = new CommentSamples();
  const {rows} = await pool.query<{ detected: Date; ms: number; comment: boolean; userId: string; channel: string }>(`
    SELECT message_details->>'sessionUserId' AS "userId", message_details->'discussion'->>'channelId' AS channel,
      first_detected_at AS detected, extract(epoch FROM first_detected_at-sent_at)::float8 * 1000 AS ms,
      jsonb_typeof(message_details->'discussion') = 'object' AS comment
    FROM (SELECT first_detected_at,sent_at,message_details FROM captured_messages
          ORDER BY id DESC LIMIT ${sampleLimit}) recent
    WHERE first_detected_at >= now()-interval '1 hour' AND sent_at <= first_detected_at`);
  const messages = new LatencyWindow(sampleLimit), comments = new LatencyWindow(sampleLimit), history = new LatencyWindow(sampleLimit);
  for (const row of rows) {
    const metric = row.ms > 3600000 ? history : row.comment ? comments : messages;
    metric.add(row.ms,row.detected.getTime());
    if (metric===comments && row.userId && row.channel) samples.observe(row.userId,row.channel,row.ms,row.detected.getTime());
  }
  const {rows:[counts]} = await pool.query<{
    activeReplies: number; awaitingApprovalReplies: number; unavailableReplies: number; unavailableMessages: number;
    pausedReplies: number; archivedReplies: number; exhaustedReplies: number;
    reviewWaitReplies: number; missingRoots: number; dependentReplies: number;
    protectedReplies: number; beforeJoinReplies: number; membershipMissingReplies: number;
    overdueHolds: number; overdueReplies: number; overdueWithoutMembership: number; oldestSeconds: number; reviews: number;
  }>(`
    WITH ${replyQueue}
    SELECT (SELECT count(*)::int FROM telegram_collection_holds WHERE retry_at<=now()) AS "overdueHolds",
      (SELECT count(*)::int FROM telegram_unavailable_messages) AS "unavailableMessages",
      count(*) FILTER (WHERE queue_state='active')::int AS "activeReplies",
      ${replySubtotals},
      count(*) FILTER (WHERE queue_state='active' AND scheduled_at<=now() AND NOT member)::int AS "overdueWithoutMembership",
      count(*) FILTER (WHERE queue_state='awaiting_approval')::int AS "awaitingApprovalReplies",
      count(*) FILTER (WHERE queue_state='unavailable')::int AS "unavailableReplies",
      count(*) FILTER (WHERE queue_state='paused')::int AS "pausedReplies",
      count(*) FILTER (WHERE queue_state='unavailable' AND membership_missing)::int AS "membershipMissingReplies",
      count(*) FILTER (WHERE queue_state='active' AND review_pending)::int AS reviews,
      greatest(0,extract(epoch FROM now()-least(min(scheduled_at) FILTER (WHERE queue_state='active'),
        (SELECT min(retry_at) FROM telegram_collection_holds)))::int) AS "oldestSeconds"
    FROM reply_queue`);
  if (!counts) throw new Error('Missing queue counts');
  const comments5m = await commentLatency(pool,5);
  const comments24h = await day();
  const delayed = await delayedChannels(pool);
  return { samples, ...counts, ...delayed, comments5m: comments5m ?? null, comments24h: comments24h ?? null,
    ...trend?.observe(counts.overdueHolds + counts.overdueReplies), commentWindowDays: CommentWindow.days,
    messages: messages.snapshot() ?? null, comments: comments.snapshot() ?? null,
    history: history.snapshot() ?? null };
}

export class CollectionMetrics {
  readonly #pool: Pool;
  readonly #trend = new BacklogTrend();
  #day?: { until: number; value: Latency | undefined };
  #pending?: ReturnType<typeof measureCollection>;
  #until = 0;

  constructor(pool: Pool) { this.#pool = pool; }

  read() {
    if (!this.#pending || Date.now() >= this.#until) {
      this.#until = Infinity;
      this.#pending = measureCollection(this.#pool, async () => {
        if (!this.#day || this.#day.until <= Date.now()) {
          const value = await commentLatency(this.#pool,1440);
          this.#day = { value, until:Date.now()+300000 };
        }
        return this.#day.value;
      }, this.#trend).then(summary => {
        this.#until = Date.now()+30000;
        return summary;
      }).catch(error => { this.#until = 0; throw error; });
    }
    return this.#pending;
  }
}
