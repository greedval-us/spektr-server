import type { Lemmatizer } from '../../contracts/lemma-index.ts';

export interface DictionaryIndex {
  prepare(dictionary: Lemmatizer): Generator<void, () => void>;
}

export interface DictionarySource {
  readonly current: Lemmatizer;
  track(index: DictionaryIndex): void;
}

// Merged segments and short-lived preview rules must be collectable even
// if a dictionary is never replaced. A Set iterator also visits additions
// made while preparation is yielding to the message loop.
export class LiveIndexes {
  readonly #live = new Set<WeakRef<DictionaryIndex>>();
  readonly #cleanup = new FinalizationRegistry<WeakRef<DictionaryIndex>>(ref => this.#live.delete(ref));

  track(index: DictionaryIndex) {
    const ref = new WeakRef(index);
    this.#live.add(ref);
    this.#cleanup.register(index, ref);
  }

  *prepare(dictionary: Lemmatizer) {
    const commits: (() => void)[] = [];
    for (const ref of this.#live) {
      const index = ref.deref();
      if (!index) {
        this.#live.delete(ref);
        continue;
      }
      commits.push(yield* index.prepare(dictionary));
      // A catalog can also consist of many segments smaller than one batch.
      yield;
    }
    return () => { for (const commit of commits) commit(); };
  }
}
