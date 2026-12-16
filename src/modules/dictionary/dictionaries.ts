import { setImmediate } from 'node:timers/promises';
import { PersonalDictionary, Vocabulary } from '../../contracts/vocabulary.ts';
import type { DictionaryUpdates } from './dictionary-updates.ts';
import { LiveIndexes, type DictionaryIndex, type DictionarySource } from './live-indexes.ts';
import type { WikiUpdates } from './wiki-updates.ts';

type Primary = Pick<DictionaryUpdates, 'current' | 'archive' | 'hash'>;
type Supplement = Pick<WikiUpdates, 'current' | 'archive' | 'hash'>;

export class Dictionaries implements DictionarySource {
  readonly #primary: Primary;
  readonly #wiki: Supplement;
  readonly #indexes = new LiveIndexes();
  #personal = new PersonalDictionary([]);
  #snapshot;
  #tail = Promise.resolve();

  constructor(primary: Primary, wiki: Supplement) {
    this.#primary = primary;
    this.#wiki = wiki;
    this.#snapshot = this.#build();
  }

  #build() {
    const primary = this.#primary.current;
    const wiki = this.#wiki.current;
    const primaryArchive = this.#primary.archive;
    const wikiArchive = this.#wiki.archive;
    return { primary, wiki, primaryArchive, wikiArchive,
      primaryHash: this.#primary.hash, wikiHash: this.#wiki.hash,
      vocabulary: new Vocabulary(primary, wiki, this.#personal) };
  }

  get current() { return this.#snapshot.vocabulary; }

  track(index: DictionaryIndex) { this.#indexes.track(index); }

  setPersonal(personal: PersonalDictionary) {
    this.#personal = personal;
    this.#snapshot = { ...this.#snapshot, vocabulary: this.current.withPersonal(personal) };
  }

  activate() {
    const pending = this.#tail.then(() => this.#activate());
    this.#tail = pending.catch(() => {});
    return pending;
  }

  async #activate() {
    while (this.#snapshot.primary !== this.#primary.current || this.#snapshot.wiki !== this.#wiki.current) {
      const personal = this.#personal;
      const next = this.#build();
      const preparation = this.#indexes.prepare(next.vocabulary);
      // No await between exhausting the live registry and publication. This
      // includes any segments imported while the replacement was in flight.
      while (personal === this.#personal && next.primary === this.#primary.current && next.wiki === this.#wiki.current) {
        const step = preparation.next();
        if (step.done) {
          step.value();
          this.#snapshot = next;
          return;
        }
        await setImmediate();
      }
    }
  }

  versions() {
    const { primary, wiki, primaryHash, wikiHash } = this.#snapshot;
    return { primaryRevision: primary.revision, wikiDate: wiki.date, primaryHash, wikiHash,
      automatic: process.env.SPEKTR_DICTIONARY_UPDATES !== '0' };
  }

  archive(hash: string) {
    const { primaryHash, wikiHash, primaryArchive, wikiArchive } = this.#snapshot;
    if (hash === primaryHash) return primaryArchive;
    if (hash === wikiHash) return wikiArchive;
  }
}
