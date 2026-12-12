import { phraseKey } from '../../../contracts/text.js';
import { RuleIndex } from './rule-index.js';
import { isPositiveId, isRulePriority, MAX_RULE_PRIORITY } from '../../../validation.js';

export { phraseKey };

const fields = new Set(['kind', 'value', 'priority']);
const storedFields = new Set([...fields, 'ruleId', 'collectionId', 'collectionName', 'comment']);

function russianStem(key) {
  if (!/^[а-яё]+$/u.test(key)) return null;
  const stem = key.replace(/[аяоеьй]$/u, '');
  return stem.length >= 4 ? stem : null;
}

function normalizeRule(input, label, allowedFields) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(field => !allowedFields.has(field))) {
    throw new TypeError(`${label} must be an object with kind, value and priority`);
  }
  const { kind, value, priority } = input;
  if (kind !== 'phrase' && kind !== 'sender') {
    throw new TypeError(`${label}.kind must be phrase or sender`);
  }
  if (!isRulePriority(priority)) {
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
  return { ...input, value: canonicalValue };
}

function compileEntries(rawRules, combineDuplicates) {
  if (!Array.isArray(rawRules)) {
    throw new TypeError('Rules must be an array');
  }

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
    compiled.push({ order: index, key, rule, stem: kind === 'phrase' ? russianStem(key) : null });
  }
  return compiled;
}

/**
 * Match literal substrings or the start of a Russian word sharing a stem of
 * at least four letters with a single-word rule. Preserve the original text
 * of the earliest match. Sender IDs are always exact strings.
 */
export function compileRules(rawRules, { combineDuplicates = false } = {}) {
  const index = new RuleIndex(compileEntries(rawRules, combineDuplicates));
  return Object.assign(index.match, { ruleCount: index.ruleCount });
}

export function createCatalogIndex(rows) {
  const index = new RuleIndex(compileEntries(rows, true));
  return {
    get ruleCount() { return index.ruleCount; },
    match: index.match,
    append: additions => index.append(compileEntries(additions, true)),
  };
}
