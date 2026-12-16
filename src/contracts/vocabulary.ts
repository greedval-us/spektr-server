export { Wiktionary } from './wiktionary.ts';
import type { Lemmatizer } from './lemma-index.ts';

export type Entry = { lemma: string; forms: string[] };
export type DictionarySnapshot = { entries: Entry[] } & (
  { primary: Uint8Array; wiki: Uint8Array } | { primary?: never; wiki?: never }
);
export const maxEntries = 500;
export const maxForms = 32;
export const wordPattern = /^[а-яё]{1,64}$/u;

export class PersonalDictionary implements Lemmatizer {
  readonly #forms = new Map<string, string>();

  constructor(entries: Entry[]) {
    if (entries.length > maxEntries) throw new Error('Dictionary is full');
    for (const { lemma, forms } of entries) {
      if (!forms.length || forms.length > maxForms) throw new Error('Invalid number of forms');
      for (const word of [lemma, ...forms]) {
        if (!wordPattern.test(word) || this.#forms.has(word)) throw new Error('Invalid or duplicate form');
        this.#forms.set(word, lemma);
      }
    }
  }

  *changesSince(previous: PersonalDictionary) {
    for (const [word, lemma] of this.#forms) {
      if (previous.#forms.get(word) !== lemma) yield word;
    }
    for (const word of previous.#forms.keys()) {
      if (!this.#forms.has(word)) yield word;
    }
  }

  lemmas(word: string) {
    const lemma = this.#forms.get(word);
    return lemma ? [lemma] : [];
  }
}

export class Vocabulary implements Lemmatizer {
  readonly #primary: Lemmatizer;
  readonly #extra: Lemmatizer;
  readonly #personal: PersonalDictionary;
  #recent = new Map<string, readonly string[]>();
  #previous = new Map<string, readonly string[]>();

  constructor(primary: Lemmatizer, extra: Lemmatizer, personal: PersonalDictionary) {
    this.#primary = primary;
    this.#extra = extra;
    this.#personal = personal;
  }

  withPersonal(personal: PersonalDictionary) {
    return new Vocabulary(this.#primary, this.#extra, personal);
  }

  changesSince(previous: Lemmatizer) {
    if (previous instanceof Vocabulary && previous.#primary === this.#primary && previous.#extra === this.#extra) {
      return this.#personal.changesSince(previous.#personal);
    }
  }

  lemmas(word: string) {
    if (!/^[а-яё]{1,128}$/u.test(word)) return [word];
    const cached = this.#recent.get(word);
    if (cached) return cached;
    const result = this.#previous.get(word) ?? this.#resolve(word);
    // Rotate half the cache at a time and promote words reused across batches.
    if (this.#recent.size >= 8192) {
      this.#previous = this.#recent;
      this.#recent = new Map();
    }
    this.#recent.set(word, result);
    return result;
  }

  #resolve(word: string) {
    const manual = this.#personal.lemmas(word);
    if (manual.length) return manual;
    const primary = this.#primary.lemmas(word);
    const extra = this.#extra.lemmas(word);
    return extra.length ? [...new Set([...primary, ...extra])] : primary;
  }
}
