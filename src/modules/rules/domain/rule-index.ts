import { originalOffsets, phraseKey } from '../../../contracts/text.js';
import type { DictionarySource } from '../../dictionary/live-indexes.ts';
import { LemmaText } from '../../../contracts/lemma-index.ts';
import { createPhraseIndex } from './phrase-index.ts';
import type { CompiledRule, MatchRange, MatchRules, RuleHits } from './rule.ts';

type Hit = [CompiledRule, MatchRange];
type Segment = { phrases: CompiledRule[]; search: ReturnType<typeof createPhraseIndex> };

const inputOrder = ([a]: Hit, [b]: Hit) => a.order - b.order;

// A batch can add phrases after senders, and PostgreSQL RETURNING has no
// guaranteed order. Use the same (kind, bigint ID) order as loadStoredRules.
function catalogOrder([{ rule: a }]: Hit, [{ rule: b }]: Hit) {
  if (a.kind !== b.kind) return a.kind === 'phrase' ? -1 : 1;
  if (a.ruleId === b.ruleId) return 0;
  if (a.ruleId == null) return -1;
  if (b.ruleId == null) return 1;
  // IDs are canonical positive decimal strings. Compare without allocating two bigints per comparison.
  return a.ruleId.length - b.ruleId.length || (a.ruleId < b.ruleId ? -1 : 1);
}

// Keep at most one automaton per power-of-two size class. A small import
// doesn't re-index the existing catalog. Each merge moves up a size class.
function mergePhrases(segments: Segment[], additions: CompiledRule[], dictionary: DictionarySource) {
  const next = segments.slice();
  let phrases = additions;
  for (let last = next.at(-1); last; last = next.at(-1)) {
    if (Math.floor(Math.log2(last.phrases.length)) > Math.floor(Math.log2(phrases.length))) break;
    phrases = last.phrases.concat(phrases);
    next.pop();
  }
  next.push({ phrases, search: createPhraseIndex(phrases, dictionary) });
  return next;
}

export class RuleIndex {
  readonly #senders = new Map<string, CompiledRule[]>();
  #segments: Segment[] = [];
  readonly #highest = new Map<string | null | undefined, number>();
  #count = 0;
  #order = inputOrder;

  readonly #dictionary: DictionarySource;

  constructor(entries: CompiledRule[], dictionary: DictionarySource) {
    this.#dictionary = dictionary;
    this.#add(entries);
  }

  get ruleCount() { return this.#count; }

  append(entries: CompiledRule[]) {
    this.#add(entries);
    this.#order = catalogOrder;
  }

  #add(entries: CompiledRule[]) {
    // Build before publication. A failed compilation leaves the live index intact.
    const phrases = entries.filter(entry => entry.rule.kind === 'phrase');
    if (phrases.length) this.#segments = mergePhrases(this.#segments, phrases, this.#dictionary);
    for (const { rule } of phrases) {
      const previous = this.#highest.get(rule.collectionId) ?? -1;
      this.#highest.set(rule.collectionId, Math.max(previous, rule.priority));
    }
    for (const entry of entries) {
      if (entry.rule.kind !== 'sender') continue;
      const existing = this.#senders.get(entry.key);
      if (existing) existing.push(entry);
      else this.#senders.set(entry.key, [entry]);
    }
    this.#count += entries.length;
  }

  match: MatchRules = (message, allowsRule, collectionId, minPriority = 0) => {
    const readText = this.#segments.length && (collectionId == null || (this.#highest.get(collectionId) ?? -1) >= minPriority);
    const source = readText ? message.text || message.caption || '' : '';
    const body: string = phraseKey(source);
    const hits: RuleHits = new Map();
    if (body) {
      const text = new LemmaText(body);
      for (const segment of this.#segments) segment.search(text, hits);
    }
    if (message.senderId) for (const entry of this.#senders.get(message.senderId) ?? []) hits.set(entry, null);
    if (!hits.size) return [];
    const positional = body.length === source.length && body === source.toLowerCase();
    let offsets;
    const matches = [];
    for (const [{ rule }, range] of [...hits].sort(this.#order)) {
      if (rule.priority < minPriority) continue;
      if (collectionId != null && rule.collectionId !== collectionId) continue;
      if (allowsRule && !allowsRule(rule)) continue;
      let matchedText = rule.value;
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
