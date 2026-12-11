import { joinRetry, telegramConfig } from '../config/telegram.js';

export function validFloodWaitSeconds(seconds) {
  return Number.isInteger(seconds) && seconds >= 0 && seconds <= telegramConfig.maxFloodWaitSeconds;
}

export function effectiveFloodWaitSeconds(wait) {
  if (wait?.accountAtCapacity) return telegramConfig.maxFloodWaitSeconds;
  return Math.max(1, wait?.retryAfterSeconds ?? joinRetry.defaultFloodWaitSeconds);
}
