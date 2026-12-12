import { telegramConfig } from '../config/telegram.js';

/** @param {unknown} seconds @returns {seconds is number} */
export function validFloodWaitSeconds(seconds) {
  return typeof seconds === 'number' && Number.isInteger(seconds) && seconds >= 0 && seconds <= telegramConfig.maxFloodWaitSeconds;
}

/** @param {{ accountAtCapacity?: boolean | undefined, retryAfterSeconds?: number | undefined }} [wait] */
export function effectiveFloodWaitSeconds(wait) {
  if (wait?.accountAtCapacity) return telegramConfig.maxFloodWaitSeconds;
  return Math.max(1, wait?.retryAfterSeconds ?? telegramConfig.defaultFloodWaitSeconds);
}
