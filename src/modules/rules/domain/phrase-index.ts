import { LemmaIndex, type LemmaText } from '../../../contracts/lemma-index.ts';
import type { DictionarySource } from '../../dictionary/live-indexes.ts';
import type { CompiledRule, RuleHits } from './rule.ts';
import { LiteralIndex } from './literal-index.ts';

export function createPhraseIndex(entries: CompiledRule[], source: DictionarySource) {
  const literals = new LiteralIndex(entries);
  const lemmas = new LemmaIndex<CompiledRule>(source.current);
  for (const entry of entries) lemmas.add(entry.key, entry);
  source.track(lemmas);

  return function search(text: string | LemmaText, hits: RuleHits = new Map()) {
    literals.search(typeof text === 'string' ? text : text.body, hits);
    // A dictionary change affects both sides of the comparison, even when
    // no catalog rows have changed. Keep the literal automaton intact.
    lemmas.setDictionary(source.current);
    for (const { entry, start, end } of lemmas.find(text)) {
      if (start <= (hits.get(entry)?.start ?? Infinity)) hits.set(entry, { start, end });
    }
    return hits;
  };
}
