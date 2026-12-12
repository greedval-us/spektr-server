export const databaseTimeouts = Object.freeze({
  connectionMs: 5_000,
  // Leave time for the 503 response before the desktop and Compose deadlines.
  healthMs: 3_000,
  cleanupLockMs: 15_000,
});

export const matchFeedConfig = Object.freeze({
  maxCachedViewers: 128,
  streamReasonBatchSize: 128,
});
