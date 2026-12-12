import { originalOffsets, phraseKey } from '../../../contracts/text.js';
import { createPhraseIndex } from './phrase-index.js';

const inputOrder = ([a], [b]) => a.order - b.order;

// A batch can add phrases after senders, and PostgreSQL RETURNING has no
// guaranteed order. Use the same (kind, bigint ID) order as loadStoredRules.
function catalogOrder([{ rule: a }], [{ rule: b }]) {
  if (a.kind !== b.kind) return a.kind === 'phrase' ? -1 : 1;
  if (a.ruleId === b.ruleId) return 0;
  return BigInt(a.ruleId) < BigInt(b.ruleId) ? -1 : 1;
}

// Keep at most one automaton per power-of-two size class. A small import
// doesn't re-index the existing catalog. Each merge moves up a size class.
function mergePhrases(segments, additions) {
  const next = segments.slice();
  let phrases = additions;
  while (next.length && Math.floor(Math.log2(next.at(-1).phrases.length)) <= Math.floor(Math.log2(phrases.length))) {
    phrases = next.pop().phrases.concat(phrases);
  }
  next.push({ phrases, search: createPhraseIndex(phrases) });
  return next;
}

export class RuleIndex {
  #senders = new Map();
  #segments = [];
  #highest = new Map();
  #count = 0;
  #order = inputOrder;

  constructor(entries) {
    this.#add(entries);
  }

  get ruleCount() { return this.#count; }

  append(entries) {
    this.#add(entries);
    this.#order = catalogOrder;
  }

  #add(entries) {
    // Build before publication. A failed compilation leaves the live index intact.
    const phrases = entries.filter(entry => entry.rule.kind === 'phrase');
    if (phrases.length) this.#segments = mergePhrases(this.#segments, phrases);
    for (const { rule } of phrases) {
      const previous = this.#highest.get(rule.collectionId) ?? -1;
      this.#highest.set(rule.collectionId, Math.max(previous, rule.priority));
    }
    for (const entry of entries) {
      if (entry.rule.kind !== 'sender') continue;
      if (!this.#senders.has(entry.key)) this.#senders.set(entry.key, []);
      this.#senders.get(entry.key).push(entry);
    }
    this.#count += entries.length;
  }

  match = (message, allowsRule, collectionId, minPriority = 0) => {
    const readText = this.#segments.length && (collectionId == null || this.#highest.get(collectionId) >= minPriority);
    const source = readText ? message.text || message.caption || '' : '';
    const body = phraseKey(source);
    const hits = new Map();
    if (body) for (const segment of this.#segments) segment.search(body, hits);
    for (const entry of this.#senders.get(message.senderId) ?? []) hits.set(entry, null);
    if (!hits.size) return [];
    const positional = body.length === source.length && body === source.toLowerCase();
    let offsets;
    const matches = [];
    for (const [{ rule }, range] of [...hits].sort(this.#order)) {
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
