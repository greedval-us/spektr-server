export const MAX_SIGNED_ID = 2n ** 63n - 1n;
const MIN_SIGNED_ID = -(2n ** 63n);
export const MAX_RULE_PRIORITY = 2 ** 31 - 1;

// Decimal strings keep IDs above Number.MAX_SAFE_INTEGER exact through the database boundary.
/** @param {unknown} value @returns {value is string} */
export function isPositiveId(value) {
  return typeof value === 'string' && /^[1-9]\d{0,18}$/.test(value) && BigInt(value) <= MAX_SIGNED_ID;
}

/** @param {unknown} value @returns {value is string} */
export function isNegativeId(value) {
  return typeof value === 'string' && /^-[1-9]\d{0,18}$/.test(value) && BigInt(value) >= MIN_SIGNED_ID;
}

/** @param {unknown} value @returns {value is number} */
export function isRulePriority(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_RULE_PRIORITY;
}
