import { availableParallelism } from 'node:os';
import { transportLimits } from '../contracts/transport.js';
import { sessionLimits } from '../contracts/limits.js';
export { telegramPages, matchKinds, maxMatchViewIds, maxTargetBatchEntries, maxReferenceCodeUnits,
  captureLimits, ruleCatalogLimits } from '../contracts/limits.js';

export const telegramConfig = Object.freeze({
  connectionRetries: 3,
  // Independent per-connection limits for users and chats/channels.
  entityCache: Object.freeze({ max: 4096 }),
  identityTimeoutMs: 45_000,
  maxPendingPerAccount: 64,
  maxPendingMessages: 128,
  maxConcurrentRestores: 2,
  maxConcurrentSessionReads: 16,
  loginTimeoutMs: transportLimits.loginTimeoutMs,
  loginLeaseGraceSeconds: 30,
  defaultFloodWaitSeconds: 60,
  ...sessionLimits,
  membershipFreshnessMs: 60_000,
  membershipRetryMs: 30_000,
  membershipChangeDelayMs: 2_000,
  membershipChangeGapMs: 10_000,
});

export const telegramRpc = Object.freeze({
  maxRetryCount: 0,
  floodSleepThreshold: 0,
  timeout: 12_000,
});

export const targetRpc = Object.freeze({ ...telegramRpc, timeout: 10_000 });

export const sessionCleanup = Object.freeze({
  previewTtlMs: 10 * 60_000,
  // Each active cleanup holds a pooled PostgreSQL connection for its account lock.
  maxConcurrentJobs: 2,
});

export const joinRetry = Object.freeze({
  approvalPollSeconds: 15 * 60,
  initialDelaySeconds: 15,
  maxDelaySeconds: 3600,
});

export const removalRetry = Object.freeze({
  retrySeconds: 60,
  approvalPollSeconds: joinRetry.approvalPollSeconds,
});

export const joinWorkerSchedule = Object.freeze({
  reservationSeconds: 60,
  sharedChatRetryMs: 60_000,
  pollMs: 5_000,
  busyPollMs: 1_000,
  dispatchGapMs: 10_000,
  // Only workers explicitly configured with a zero dispatch gap run batches.
  batchSize: 4,
});
export const joinAttemptIntervalSeconds = 75 * 60;

export const replyPageSize = 12;
// Additional IDs for member chats already included in this sweep's Telegram calls.
export const replyBatchLimit = 48;

export const unreadSchedule = Object.freeze({
  pageSize: 100,
  dialogRetryPageSize: 50,
  readRetryMs: 750,
  retryJitter: 0.2,
  maxRetryMs: 5 * 60_000,
  sweepMs: 5 * 60_000,
  minimumSweepGapMs: 60_000,
  idleIntervalsMs: Object.freeze([2, 5, 10].map(minutes => minutes * 60_000)),
  requestGapMs: 1_000,
  retryMs: 30_000,
});

export const telegramRequestSchedule = Object.freeze({
  globalGapMs: 300,
  adaptive: true,
  accountGapMs: 1_000,
});

// Conservative local tuning, independent of Telegram's per-account deadlines.
export const globalPacing = Object.freeze({
  windowMs: 30_000,
  busyStarts: 50,
  stepMs: 75,
  maxSteps: 4,
  recoveryStepMs: 15_000,
});

export const dialogReadBackoff = Object.freeze({ initialMs: 2_000, maxMs: 30_000, rpcFailureMaxMs: 120_000 });

export const telegramPacing = Object.freeze({
  burstRequests: 12,
  sustainedFactor: 1.5,
  maxRecoveryFactor: 4,
  recoverySuccesses: 10,
  reconnectRetentionMs: 15 * 60_000,
});

export const discussionSchedule = Object.freeze({
  // Conservative fallback for readers without a runtime resource sampler.
  localDeliveries: Math.min(8, Math.max(1, Math.floor(availableParallelism() / 2))),
  pagesPerSweep: 16,
  catchUpPages: 32,
  recoveryPages: 16,
  recentIntervalMs: 30_000,
  linkLifetimeMs: 180_000,
  stableAssociationMs: 15 * 60_000,
  quietProbeMs: 4 * 60_000,
  restartProbeMs: 220_000,
  restartPages: 24,
  recentChannels: 4,
  recentPages: 3,
  quietIntervalsMs: Object.freeze([5, 10, 20, 30].map(minutes => minutes * 60_000)),
  postsPerPage: 8,
  commentsPerPage: 100,
  maxPendingPostUpdates: 256,
  maxRecentThreads: 512,
  maxCachedRoots: 512,
});
