import { russianWords } from './russian-words.ts';
import type { CompiledRule, RuleHits } from './rule.ts';

type TerminalStates = Map<number, CompiledRule[]>;

// Aho–Corasick with sparse transitions shared by all collections. Encode
// each (state, UTF-16 unit) pair as one number rather than a Map per prefix.
const edge = (state: number, unit: number) => state * 65536 + unit;

function append(map: TerminalStates, state: number, entry: CompiledRule) {
  const existing = map.get(state);
  if (existing) existing.push(entry);
  else map.set(state, [entry]);
}

export function createPhraseIndex(entries: CompiledRule[]) {
  const transitions = new Map<number, number>();
  const literals: TerminalStates = new Map();
  const stems: TerminalStates = new Map();
  const suffix = [0];
  const output = [0];

  function advance(state: number, unit: number) {
    while (state && !transitions.has(edge(state, unit))) state = suffix[state] ?? 0;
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
      let target = transitions.get(key);
      if (target === undefined) {
        const link = state ? advance(suffix[state] ?? 0, unit) : 0;
        target = suffix.length;
        transitions.set(key, target);
        suffix.push(link);
        output.push(literals.has(link) ? link : output[link] ?? 0);
      }
      item.state = target;
      if (entry.stem?.length === i + 1) append(stems, item.state, entry);
      if (entry.key.length === i + 1) append(literals, item.state, entry);
      else next.push(item);
    }
    pending = next;
  }

  return function search(body: string, hits: RuleHits = new Map()) {
    let state = 0;
    for (let i = 0; i < body.length; i++) {
      state = advance(state, body.charCodeAt(i));
      for (let match = literals.has(state) ? state : output[state]; match; match = output[match]) {
        for (const entry of literals.get(match) ?? []) {
          if (!hits.has(entry)) hits.set(entry, { start: i + 1 - entry.key.length, end: i + 1 });
        }
      }
    }
    if (!stems.size) return hits;
    // At the same position, preserve the whole Russian word as evidence.
    for (const word of russianWords(body)) {
      let prefix = 0;
      for (const char of word[0]) {
        prefix = transitions.get(edge(prefix, char.charCodeAt(0))) ?? 0;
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
