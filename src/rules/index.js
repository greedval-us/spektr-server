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

function phraseSearch(source) {
  const body = phraseKey(source);
  const positional = body.length === source.length && body === source.toLowerCase();
  let offsets;
  let words;
  return (key, stem) => {
    let start = body.indexOf(key);
    let length = key.length;
    if (stem) {
      words ??= [...body.matchAll(/(?<![\p{L}\p{N}\p{M}_])[а-яё]{4,}(?![\p{L}\p{N}\p{M}_])/gu)];
      const word = words.find(match => match[0].startsWith(stem));
      if (word && (start < 0 || word.index <= start)) {
        start = word.index;
        length = word[0].length;
      }
    }
    if (start < 0) return null;
    if (positional) return source.slice(start, start + length);
    offsets ??= originalOffsets(source);
    return source.slice(offsets.starts[start], offsets.ends[start + length - 1]);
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
    compiled.push({ key, rule, stem: kind === 'phrase' ? russianStem(key) : null });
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
  function matchRules(message, allowsRule) {
    let findPhrase;
    const matches = [];
    for (const { key, rule, stem } of compiled) {
      if (allowsRule && !allowsRule(rule)) continue;
      if (rule.kind === 'phrase') findPhrase ??= phraseSearch(message.text || message.caption || '');
      const matchedText = rule.kind === 'phrase' ? findPhrase(key, stem) : message.senderId;
      if (rule.kind === 'sender' ? matchedText === key : matchedText !== null) {
        matches.push({ ...rule, matchedText });
      }
    }
    return matches;
  }
  return Object.assign(matchRules, { ruleCount: compiled.length });
}
