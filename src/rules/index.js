import { createPhraseIndex } from './phrase-index.js';
import { isPositiveId, isRulePriority, MAX_RULE_PRIORITY } from '../validation.js';

const fields = new Set(['kind', 'value', 'priority']);
const storedFields = new Set([...fields, 'ruleId', 'collectionId', 'collectionName', 'comment']);
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export function phraseKey(value) {
  return value.normalize('NFC').toLowerCase().normalize('NFC');
}

function russianStem(key) {
  if (!/^[а-яё]+$/u.test(key)) return null;
  const stem = key.replace(/[аяоеьй]$/u, '');
  return stem.length >= 4 ? stem : null;
}

// Lowercasing or NFC can change the length of the text (e.g. İ or е + ◌̈).
// Map changed graphemes back to the original evidence, including combining marks.
function originalOffsets(source) {
  const starts = [];
  const ends = [];
  for (const { segment, index } of graphemes.segment(source)) {
    const key = phraseKey(segment);
    const positional = key.length === segment.length && key === segment.toLowerCase();
    for (let offset = 0; offset < key.length; offset++) {
      starts.push(positional ? index + offset : index);
      ends.push(positional ? index + offset + 1 : index + segment.length);
    }
  }
  return { starts, ends };
}

function createIndex(entries) {
  const senders = Map.groupBy(entries.filter(entry => entry.rule.kind === 'sender'), entry => entry.key);
  const phrases = entries.filter(entry => entry.rule.kind === 'phrase');
  const search = phrases.length && createPhraseIndex(phrases);
  const highest = new Map();
  for (const { rule } of phrases) {
    highest.set(rule.collectionId, Math.max(highest.get(rule.collectionId) ?? -1, rule.priority));
  }
  return (message, allowsRule, collectionId, minPriority = 0) => {
    const readText = search && (collectionId == null || highest.get(collectionId) >= minPriority);
    const source = readText ? message.text || message.caption || '' : '';
    const body = phraseKey(source);
    let offsets;
    const hits = body ? search(body) : new Map();
    for (const entry of senders.get(message.senderId) ?? []) hits.set(entry, null);
    if (!hits.size) return [];
    const positional = body.length === source.length && body === source.toLowerCase();
    const matches = [];
    for (const [entry, range] of [...hits].sort(([a], [b]) => a.order - b.order)) {
      const { rule } = entry;
      if (collectionId != null && rule.collectionId !== collectionId) continue;
      if (allowsRule && !allowsRule(rule)) continue;
      let matchedText = message.senderId;
      if (range) {
        const { start, end } = range;
        if (positional) matchedText = source.slice(start, end);
        else {
          offsets ??= originalOffsets(source);
          matchedText = source.slice(offsets.starts[start], offsets.ends[end - 1]);
        }
      }
      matches.push({ ...rule, matchedText });
    }
    return matches;
  };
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
  const compiled = compileEntries(rawRules, combineDuplicates);
  return Object.assign(createIndex(compiled), { ruleCount: compiled.length });
}
