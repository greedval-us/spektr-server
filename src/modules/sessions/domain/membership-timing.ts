import { telegramConfig } from '../../../config/telegram.js';

const { membershipFreshnessMs, membershipRetryMs, membershipChangeDelayMs, membershipChangeGapMs } = telegramConfig;

export const membershipTiming = {
  isFresh: (now: number, completedAt: number) => now - completedAt < membershipFreshnessMs,
  nextChange: (now: number) => now + membershipChangeGapMs,
  changeDelay: (now: number, nextChangeAt: number) => Math.max(membershipChangeDelayMs, nextChangeAt - now),
  retryDelay(error?: unknown) {
    const seconds = error && typeof error === 'object' && 'retryAfterSeconds' in error
      ? Number(error.retryAfterSeconds) : NaN;
    return Number.isFinite(seconds) ? Math.max(membershipRetryMs, seconds * 1000) : membershipRetryMs;
  },
};
