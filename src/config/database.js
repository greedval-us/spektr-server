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

export const captureBatch = Object.freeze({ rows: 32, bytes: 1024 * 1024 });
export const deferredBatch = Object.freeze({ rows: 128 });

export const capturePressure = Object.freeze({ rows: 96, bytes: 8 * 1024 * 1024 });
export const deferredPressure = Object.freeze({ rows: 512 });
