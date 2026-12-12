import { membershipFilters } from '../../../config/membership-filters.js';
import { captureLimits, telegramPages } from '../../../config/telegram.js';
import { failure } from '../../../errors.js';
import { positiveId, requireAccountName } from '../../../request-validation.js';
import { isNegativeId } from '../../../validation.js';

export type Membership = { chatId: string; title: string; username: string; kind: 'group' | 'channel' };
export type MembershipQuery = {
  accountName: string;
  userId?: string;
  beforeId?: string;
  limit?: number;
  search?: string;
  kind?: string;
  capture?: string;
};
export type MembershipPage = {
  memberships: (Membership & { paused?: boolean; scenarioId?: string; scenarioName?: string })[];
  snapshotUserId?: string;
  nextBeforeId: string;
  syncedAt: string;
};

export const invalidList = 'Invalid membership list argument.';
const kindValues: ReadonlySet<string> = new Set(membershipFilters.kind);
const captureValues: ReadonlySet<string> = new Set(membershipFilters.capture);

export function membershipPage({ accountName, userId, beforeId = '', limit = 0, search = '', kind = '', capture = '' }: MembershipQuery) {
  requireAccountName(accountName, invalidList);
  if (userId !== undefined) positiveId(userId, invalidList);
  if ((beforeId !== '' && !isNegativeId(beforeId)) || !Number.isInteger(limit) || limit < 0 || limit > telegramPages.maxSize ||
      typeof search !== 'string' || !search.isWellFormed() || search.includes('\0') || search.length > captureLimits.searchLength ||
      !kindValues.has(kind) || !captureValues.has(capture)) {
    throw failure('INVALID_ARGUMENT', invalidList);
  }
  const size = limit || telegramPages.defaultSize;
  return { accountName, userId, beforeId, size, search: search.trim(), kind, capture };
}
