export const databaseTimeouts = Object.freeze({
  connectionMs: 5_000,
  cleanupLockMs: 15_000,
});

export const matchFeedConfig = Object.freeze({
  maxCachedViewers: 128,
  streamReasonBatchSize: 128,
});
