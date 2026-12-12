export const telegramConfig = Object.freeze({
  connectionRetries: 3,
  maxConcurrentRestores: 2,
  loginTimeoutMs: 5 * 60_000,
  loginLeaseGraceSeconds: 30,
  defaultFloodWaitSeconds: 60,
  maxFloodWaitSeconds: 2_147_483_647,
  maxAccountNameLength: 64,
  maxPhoneNumberBytes: 64,
  maxChallengeAnswerBytes: 4 * 1024,
  membershipFreshnessMs: 60_000,
  membershipRetryMs: 30_000,
  membershipChangeDelayMs: 2_000,
  membershipChangeGapMs: 10_000,
});

export const telegramPages = Object.freeze({ defaultSize: 50, maxSize: 100 });

export const matchKinds = Object.freeze({ message: 'message', comment: 'comment' });
export const maxMatchViewIds = 100;
export const maxTargetBatchEntries = 100;
export const maxReferenceCodeUnits = 256;

export const captureLimits = Object.freeze({ scenarioName: 80, searchLength: 128, maxChats: 100 });

export const ruleCatalogLimits = Object.freeze({ maxOffset: 0xffffffff, maxBatchEntries: 100 });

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
  pollMs: 5_000,
  busyPollMs: 1_000,
  dispatchGapMs: 10_000,
  // Only workers explicitly configured with a zero dispatch gap run batches.
  batchSize: 4,
});
export const joinAttemptIntervalSeconds = 75 * 60;

export const unreadSchedule = Object.freeze({
  pageSize: 100,
  sweepMs: 5 * 60_000,
  minimumSweepGapMs: 60_000,
  requestGapMs: 1_000,
  retryMs: 30_000,
});

export const telegramRequestSchedule = Object.freeze({
  globalGapMs: 300,
  accountGapMs: 1_000,
});

export const discussionSchedule = Object.freeze({
  pagesPerSweep: 16,
  postsPerPage: 8,
  commentsPerPage: 100,
  maxPendingPostUpdates: 256,
  maxRecentThreads: 512,
  maxCachedRoots: 512,
});
