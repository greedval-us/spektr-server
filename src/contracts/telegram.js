import { sessionLimits } from './limits.js';

// The protobuf descriptor is the source of truth. Zero is unspecified.
/** @param {{type: unknown}} descriptor */
export function loginChallengeKinds(descriptor) {
  const enums = /** @type {{enumType: {name: string, value: {number: number, name: string}[]}[]}} */ (descriptor.type);
  const kind = enums.enumType.find(type => type.name === 'Kind');
  if (!kind) throw new TypeError('Missing LoginChallenge.Kind');
  return new Set(kind.value.filter(item => item.number !== 0).map(item => item.name));
}

// Windows device names cannot be used as session file names on the server.
export const ACCOUNT_NAME_PATTERN = `(?!(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$)[a-z0-9][a-z0-9_\\-]{0,${sessionLimits.maxAccountNameLength - 1}}`;
const account = new RegExp('^' + ACCOUNT_NAME_PATTERN + '$', 'v');

/** @param {unknown} value @returns {value is string} */
export function isValidAccountName(value) {
  return typeof value === 'string' && account.test(value);
}

// Telegram uses some first path segments for actions, even when followed by a number.
// https://core.telegram.org/api/links
const specialPaths = new Set([
  'a', 'addemoji', 'addlist', 'addstickers', 'addstyle', 'addtheme', 'auction', 'auth', 'bg', 'boost',
  'c', 'call', 'confirmphone', 'contact', 'giftcode', 'invoice', 'iv', 'joinchat', 'k', 'login', 'm', 'msg',
  'newbot', 'nft', 'oauth', 'proxy', 's', 'setlanguage', 'share', 'socks', 'web', 'www', 'z',
]);
const publicName = /^[a-z][a-z0-9_]{0,31}$/i;
const phone = /^\+[1-9][0-9]{4,14}$/;
export const PHONE_NUMBER_PATTERN = phone.source.slice(1, -1);

/** @param {unknown} value @returns {value is string} */
export function isPhoneNumber(value) {
  return typeof value === 'string' && phone.test(value);
}

/** @param {unknown} value @returns {value is string} */
export function isPublicUsername(value) {
  return typeof value === 'string' && publicName.test(value) && !specialPaths.has(value.toLowerCase());
}
