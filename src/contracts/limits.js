import { transportLimits } from './transport.js';

export const sessionLimits = Object.freeze({
  maxFloodWaitSeconds: 2_147_483_647,
  maxAccountNameLength: 64,
  maxPhoneNumberBytes: 64,
  maxChallengeAnswerBytes: 4 * 1024,
});

export const telegramPages = Object.freeze({ defaultSize: 50, maxSize: 100 });

export const matchKinds = Object.freeze({ message: 'message', comment: 'comment' });
export const maxMatchViewIds = 100;
export const maxTargetBatchEntries = 100;
export const maxReferenceCodeUnits = 256;

export const captureLimits = Object.freeze({ scenarioName: 80, searchLength: 128, maxChats: 100 });

// Reserve room for identity, version and pagination fields after a rename.
export const ruleCatalogLimits = Object.freeze({
  maxOffset: 0xffffffff, maxBatchEntries: 100, maxCollectionNameBytes: transportLimits.maxRequestBytes - 128,
});

const utf8 = new TextEncoder();
/** @param {string} name */
export function isCollectionNameSizeValid(name) {
  return utf8.encode(name.trim().normalize('NFC')).length <= ruleCatalogLimits.maxCollectionNameBytes;
}
