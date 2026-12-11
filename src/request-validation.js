import { isValidAccountName } from './config/index.js';
import { failure } from './errors.js';
import { isNegativeId, isPositiveId } from './validation.js';

export function positiveId(id, message) {
  if (!isPositiveId(id)) throw failure('INVALID_ARGUMENT', message);
  return id;
}

export function requireChatId(chatId) {
  if (!isNegativeId(chatId)) throw failure('INVALID_ARGUMENT');
}

export function requireAccountName(accountName, message) {
  if (!isValidAccountName(accountName)) throw failure('INVALID_ARGUMENT', message);
}
