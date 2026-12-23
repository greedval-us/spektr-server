import { telegramConfig } from '../../../config/telegram.js';

const { membershipFreshnessMs, membershipRetryMs, membershipChangeDelayMs, membershipChangeGapMs } = telegramConfig;

export const membershipTiming = {
  isFresh: (now: number, completedAt: number) => now - completedAt < membershipFreshnessMs,
  nextChange: (now: number) => now + membershipChangeGapMs,
  changeDelay: (now: number, nextChangeAt: number) => Math.max(membershipChangeDelayMs, nextChangeAt - now),
  retryDelay(error?: unknown, failures = 0) {
    const seconds = error && typeof error === 'object' && 'retryAfterSeconds' in error
      ? Number(error.retryAfterSeconds) : NaN;
    const delay = membershipRetryMs * 2 ** Math.min(2, Math.max(0, failures - 1));
    return Number.isFinite(seconds) ? Math.max(delay, seconds * 1000) : delay;
  },
};
