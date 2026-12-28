import { replyQueue, replySubtotals } from './reply-queue.ts';
import type { Pool } from 'pg';
import { CommentWindow } from '../matches/domain/comment-window.ts';
import { LatencyWindow } from '../../shared/latency-window.ts';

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
export async function measureCollection(pool: Pool) {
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
  return { samples, ...counts, commentWindowDays: CommentWindow.days,
    messages: messages.snapshot() ?? null, comments: comments.snapshot() ?? null,
    history: history.snapshot() ?? null };
}

export class CollectionMetrics {
  readonly #pool: Pool;
  #pending?: ReturnType<typeof measureCollection>;
  #until = 0;

  constructor(pool: Pool) { this.#pool = pool; }

  read() {
    if (!this.#pending || Date.now() >= this.#until) {
      this.#until = Infinity;
      this.#pending = measureCollection(this.#pool).then(summary => {
        this.#until = Date.now()+30000;
        return summary;
      }).catch(error => { this.#until = 0; throw error; });
    }
    return this.#pending;
  }
}
