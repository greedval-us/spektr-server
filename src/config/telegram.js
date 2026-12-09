export const telegramConfig = Object.freeze({
  connectionRetries: 3,
  maxConcurrentRestores: 8,
  loginTimeoutMs: 5 * 60_000,
  maxAccountNameLength: 64,
  maxPhoneNumberBytes: 64,
  maxChallengeAnswerBytes: 4 * 1024,
  membershipFreshnessMs: 60_000,
});

export const joinRetry = Object.freeze({
  approvalPollSeconds: 15 * 60,
  initialDelaySeconds: 15,
  maxDelaySeconds: 3600,
  defaultFloodWaitSeconds: 60,
});

export const unreadSchedule = Object.freeze({
  sweepMs: 60_000,
  minimumSweepGapMs: 15_000,
  requestGapMs: 1_000,
  retryMs: 30_000,
});

export const discussionSchedule = Object.freeze({
  postsPerPage: 8,
  commentsPerPage: 100,
  maxPendingPostUpdates: 256,
  maxRecentThreads: 512,
});
