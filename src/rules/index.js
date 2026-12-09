const fields = new Set(['kind', 'value', 'priority']);

function phraseKey(value) {
  return value.normalize('NFC').toLowerCase().normalize('NFC');
}

/**
 * Compile rules in configuration order. Phrases are literal substrings in the
 * text or media caption, including inside words. Both sides use Unicode NFC
 * and JavaScript's locale-independent lowercase mapping. Internal spaces and
 * punctuation are significant. Sender IDs are compared as exact strings.
 */
export function compileRules(rawRules, { combineDuplicates = false } = {}) {
  if (!Array.isArray(rawRules)) {
    throw new TypeError('Rules must be an array');
  }

  const seen = { phrase: new Map(), sender: new Map() };
  const compiled = [];
  for (const [index, input] of rawRules.entries()) {
    const label = `rules[${index}]`;
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        Object.keys(input).some(field => !fields.has(field))) {
      throw new TypeError(`${label} must be an object with kind, value and priority`);
    }
    const { kind, value, priority } = input;
    if (kind !== 'phrase' && kind !== 'sender') {
      throw new TypeError(`${label}.kind must be phrase or sender`);
    }
    if (!Number.isInteger(priority) || priority < 0 || priority > 2147483647) {
      throw new TypeError(`${label}.priority must be an integer between 0 and 2147483647`);
    }
    if (typeof value !== 'string') {
      throw new TypeError(`${label}.value must be a string`);
    }
    const canonicalValue = kind === 'phrase' ? value.trim().normalize('NFC') : value;
    if (kind === 'phrase' && !canonicalValue) {
      throw new TypeError(`${label}.value must be a nonempty phrase`);
    }
    if (kind === 'sender' && !/^[1-9][0-9]*$/.test(value)) {
      throw new TypeError(`${label}.value must be a positive decimal ID without leading zeros`);
    }
    const key = kind === 'phrase' ? phraseKey(canonicalValue) : canonicalValue;
    const previous = seen[kind].get(key);
    if (previous) {
      if (!combineDuplicates) throw new TypeError(`${label} is a duplicate ${kind} rule`);
      previous.priority = Math.max(previous.priority, priority);
      continue;
    }
    const rule = { kind, value: canonicalValue, priority };
    seen[kind].set(key, rule);
    compiled.push({ key, rule });
  }

  return function matchRules(message) {
    const body = phraseKey(message.text || message.caption || '');
    const matches = [];
    for (const { key, rule } of compiled) {
      const matchesRule = rule.kind === 'phrase' ? body.includes(key) : message.senderId === key;
      if (matchesRule) matches.push({ ...rule });
    }
    return matches;
  };
}
