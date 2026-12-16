// @ts-check
/** @import { Rule, CompiledRule } from './rule.ts' */
import { phraseKey } from '../../../contracts/text.js';
import { RuleIndex } from './rule-index.ts';
import { dictionaries } from '../../../config/dictionary.ts';
import { isPositiveId, isRulePriority, MAX_RULE_PRIORITY } from '../../../validation.js';

export { phraseKey };

const fields = new Set(['kind', 'value', 'priority']);
const storedFields = new Set([...fields, 'ruleId', 'collectionId', 'collectionName', 'comment']);

/** @param {unknown} input @param {string} label @param {Set<string>} allowedFields @returns {Rule} */
function normalizeRule(input, label, allowedFields) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(field => !allowedFields.has(field))) {
    throw new TypeError(`${label} must be an object with kind, value and priority`);
  }
  const { kind, value, priority, ruleId, collectionId, collectionName, comment } = /** @type {Record<string, unknown>} */ (input);
  if (kind !== 'phrase' && kind !== 'sender') {
    throw new TypeError(`${label}.kind must be phrase or sender`);
  }
  if (typeof priority !== 'number' || !isRulePriority(priority)) {
    throw new TypeError(`${label}.priority must be an integer between 0 and ${MAX_RULE_PRIORITY}`);
  }
  if (typeof value !== 'string') {
    throw new TypeError(`${label}.value must be a string`);
  }
  const canonicalValue = kind === 'phrase' ? value.trim().normalize('NFC') : value;
  if (kind === 'phrase' && !canonicalValue) {
    throw new TypeError(`${label}.value must be a nonempty phrase`);
  }
  if (kind === 'sender' && !isPositiveId(value)) {
    throw new TypeError(`${label}.value must be a positive signed 64-bit decimal ID without leading zeros`);
  }
  if ((ruleId != null && !isPositiveId(ruleId)) || (collectionId != null && !isPositiveId(collectionId)) ||
      (collectionName != null && typeof collectionName !== 'string') || (comment != null && typeof comment !== 'string')) {
    throw new TypeError(`${label} has invalid catalog metadata`);
  }
  return { ...input, kind, value: canonicalValue, priority };
}

/** @param {unknown} rawRules @param {boolean} combineDuplicates @returns {CompiledRule[]} */
function compileEntries(rawRules, combineDuplicates) {
  if (!Array.isArray(rawRules)) {
    throw new TypeError('Rules must be an array');
  }

  /** @type {Record<Rule['kind'], Map<string, Rule>>} */
  const seen = { phrase: new Map(), sender: new Map() };
  const allowedFields = combineDuplicates ? storedFields : fields;
  const compiled = [];
  for (const [index, input] of rawRules.entries()) {
    const label = `rules[${index}]`;
    const rule = normalizeRule(input, label, allowedFields);
    const { kind, value, priority } = rule;
    const key = kind === 'phrase' ? phraseKey(value) : value;
    // Catalog rows carry a stable identity; two collections can explain the
    // same occurrence independently. Legacy rows without identity still merge.
    const anonymous = rule.ruleId == null && rule.collectionId == null;
    const previous = anonymous && seen[kind].get(key);
    if (previous) {
      if (!combineDuplicates) throw new TypeError(`${label} is a duplicate ${kind} rule`);
      previous.priority = Math.max(previous.priority, priority);
      continue;
    }
    if (anonymous) seen[kind].set(key, rule);
    compiled.push({ order: index, key, rule });
  }
  return compiled;
}

/**
 * Match literal substrings or inflected Russian words and phrases. Preserve the original text
 * of the earliest match. Sender IDs are always exact strings.
 * @param {unknown} rawRules
 * @param {{combineDuplicates?: boolean}} [options]
 */
export function compileRules(rawRules, { combineDuplicates = false } = {}) {
  const index = new RuleIndex(compileEntries(rawRules, combineDuplicates), dictionaries);
  return Object.assign(index.match, { ruleCount: index.ruleCount });
}

/**
 * @param {readonly Rule[]} rows
 * @param {import('../../dictionary/live-indexes.ts').DictionarySource} [source]
 */
export function createCatalogIndex(rows, source = dictionaries) {
  const index = new RuleIndex(compileEntries(rows, true), source);
  return {
    get ruleCount() { return index.ruleCount; },
    match: index.match,
    /** @param {readonly Rule[]} additions */
    append: additions => index.append(compileEntries(additions, true)),
  };
}
