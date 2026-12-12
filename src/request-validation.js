// @ts-check
import { isValidAccountName } from './config/index.js';
import { failure } from './errors.js';
import { isNegativeId, isPositiveId } from './validation.js';

/** @param {unknown} id @param {string} [message] @returns {string} */
export function positiveId(id, message) {
  if (typeof id !== 'string' || !isPositiveId(id)) throw failure('INVALID_ARGUMENT', message);
  return id;
}

/** @param {unknown} chatId */
export function requireChatId(chatId) {
  if (!isNegativeId(chatId)) throw failure('INVALID_ARGUMENT');
}

/** @param {unknown} accountName @param {string} [message] */
export function requireAccountName(accountName, message) {
  if (!isValidAccountName(accountName)) throw failure('INVALID_ARGUMENT', message);
}
