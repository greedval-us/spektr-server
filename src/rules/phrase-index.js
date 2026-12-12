// Aho–Corasick with sparse transitions shared by all collections. Encode
// each (state, UTF-16 unit) pair as one number rather than a Map per prefix.
const edge = (state, unit) => state * 65536 + unit;

function append(map, state, entry) {
  if (!map.has(state)) map.set(state, []);
  map.get(state).push(entry);
}

export function createPhraseIndex(entries) {
  const transitions = new Map();
  const literals = new Map();
  const stems = new Map();
  const suffix = [0];
  const output = [0];

  function advance(state, unit) {
    while (state && !transitions.has(edge(state, unit))) state = suffix[state];
    return transitions.get(edge(state, unit)) ?? 0;
  }

  // Build by depth: every proper suffix and its terminal links already exist.
  let pending = entries.map(entry => ({ entry, state: 0 }));
  for (let i = 0; pending.length; i++) {
    const next = [];
    for (const item of pending) {
      const { entry, state } = item;
      const unit = entry.key.charCodeAt(i);
      const key = edge(state, unit);
      if (!transitions.has(key)) {
        const link = state ? advance(suffix[state], unit) : 0;
        transitions.set(key, suffix.length);
        suffix.push(link);
        output.push(literals.has(link) ? link : output[link]);
      }
      item.state = transitions.get(key);
      if (entry.stem?.length === i + 1) append(stems, item.state, entry);
      if (entry.key.length === i + 1) append(literals, item.state, entry);
      else next.push(item);
    }
    pending = next;
  }

  return function search(body) {
    const hits = new Map();
    let state = 0;
    for (let i = 0; i < body.length; i++) {
      state = advance(state, body.charCodeAt(i));
      for (let match = literals.has(state) ? state : output[state]; match; match = output[match]) {
        for (const entry of literals.get(match)) {
          if (!hits.has(entry)) hits.set(entry, { start: i + 1 - entry.key.length, end: i + 1 });
        }
      }
    }
    if (!stems.size) return hits;
    // At the same position, preserve the whole Russian word as evidence.
    for (const word of body.matchAll(/(?<![\p{L}\p{N}\p{M}_])[а-яё]{4,}(?![\p{L}\p{N}\p{M}_])/gu)) {
      let prefix = 0;
      for (const char of word[0]) {
        prefix = transitions.get(edge(prefix, char.charCodeAt(0)));
        if (!prefix) break;
        for (const entry of stems.get(prefix) ?? []) {
          if (word.index <= (hits.get(entry)?.start ?? Infinity)) {
            hits.set(entry, { start: word.index, end: word.index + word[0].length });
          }
        }
      }
    }
    return hits;
  };
}
