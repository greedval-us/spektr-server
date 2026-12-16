import { LemmaBindings } from './lemma-bindings.ts';

export interface Lemmatizer {
  lemmas(word: string): readonly string[];
  // Undefined means the underlying dictionaries changed in full.
  changesSince?(previous: Lemmatizer): Iterable<string> | undefined;
}

type Span = { start: number; end: number };
type Word = Span & { lemmas: readonly string[] };
type Hit<T> = Span & { entry: T };
type Pattern<T> = {
  entry: T; key: string; begin: number; limit: number; anchor: number; next: Pattern<T> | undefined;
};

const words = (text: string) => text.matchAll(/[\p{L}\p{M}\p{N}_]+/gu);

// The caller owns the message lifetime. Segments and previews can share the
// analysis without keeping user messages in a process-wide cache.
export class LemmaText {
  readonly body: string;
  #dictionary?: Lemmatizer;
  #tokens: Word[] = [];

  constructor(body: string) { this.body = body; }

  analyze(dictionary: Lemmatizer) {
    if (dictionary !== this.#dictionary) {
      const tokens = [];
      if (/[а-яё]/u.test(this.body)) {
        for (const { 0: word, index } of words(this.body)) {
          tokens.push({ start: index, end: index + word.length, lemmas: dictionary.lemmas(word) });
        }
      }
      this.#tokens = tokens;
      this.#dictionary = dictionary;
    }
    return this.#tokens;
  }
}

// Store one number per column instead of an object for each word and an
// overallocated token array per pattern. Positions are UTF-16 offsets in key.
class PhraseTokens {
  readonly ids: number[] = [];
  readonly starts: number[] = [];
  readonly ends: number[] = [];

  add(id: number, start: number, length: number) {
    this.ids.push(id);
    this.starts.push(start);
    this.ends.push(start + length);
  }

  verify<T>(pattern: Pattern<T>, bindings: LemmaBindings, body: string, tokens: Word[], index: number): Hit<T> | undefined {
    const { entry, key, begin, limit, anchor } = pattern;
    const offset = index - anchor;
    if (offset + begin < 0 || offset + limit > tokens.length) return;
    const start = tokens[offset + begin]!.start - this.starts[begin]!;
    if (start < 0) return;
    let cursor = start;
    let previous = 0;
    for (let i = begin; i < limit; i++) {
      const word = tokens[offset + i]!;
      const position = this.starts[i]!;
      if (word.start - cursor !== position - previous || !body.startsWith(key.slice(previous, position), cursor)) return;
      if (i !== anchor && !bindings.matches(this.ids[i]!, word.lemmas)) return;
      previous = this.ends[i]!;
      cursor = word.end;
    }
    if (!body.startsWith(key.slice(previous), cursor)) return;
    return { entry, start, end: cursor + key.length - previous };
  }
}

export class LemmaIndex<T> {
  #dictionary: Lemmatizer;
  #bindings = new LemmaBindings();
  readonly #terms = new Map<string, number>();
  readonly #uses: number[] = [];
  readonly #heads: (Pattern<T> | undefined)[] = [];
  readonly #tokens = new PhraseTokens();

  constructor(dictionary: Lemmatizer) { this.#dictionary = dictionary; }

  // Stage only the dictionary-dependent part. The old bindings remain
  // searchable until the owner publishes every segment together.
  *prepare(dictionary: Lemmatizer): Generator<void, () => void> {
    const bindings = new LemmaBindings();
    for (const [word, id] of this.#terms) {
      bindings.set(id, dictionary.lemmas(word), !!this.#heads[id]);
      if ((id + 1) % 128 === 0) yield;
    }
    return () => {
      this.#bindings = bindings;
      this.#dictionary = dictionary;
    };
  }

  setDictionary(dictionary: Lemmatizer) {
    if (dictionary === this.#dictionary) return;
    const changed = dictionary.changesSince?.(this.#dictionary);
    if (!changed) throw new Error('A full dictionary replacement must be prepared before publication');
    const updates = [];
    for (const word of changed) {
      const id = this.#terms.get(word);
      if (id !== undefined) updates.push({ id, lemmas: dictionary.lemmas(word) });
    }
    for (const { id, lemmas } of updates) this.#bindings.set(id, lemmas, !!this.#heads[id]);
    this.#dictionary = dictionary;
  }

  add(key: string, entry: T) {
    if (!/[а-яё]/u.test(key)) return;
    const tokens = this.#tokens;
    const begin = tokens.ids.length;
    let anchor = begin;
    let frequency = Infinity;
    let length = 0;
    for (const { 0: word, index } of words(key)) {
      let id = this.#terms.get(word);
      if (id === undefined) {
        id = this.#terms.size;
        this.#bindings.set(id, this.#dictionary.lemmas(word), false);
        this.#terms.set(word, id);
        this.#uses.push(0);
        this.#heads.push(undefined);
      }
      const uses = this.#uses[id]! + 1;
      this.#uses[id] = uses;
      if (uses < frequency || (uses === frequency && word.length > length)) {
        anchor = tokens.ids.length;
        frequency = uses;
        length = word.length;
      }
      tokens.add(id, index, word.length);
    }
    const id = tokens.ids[anchor]!;
    const next = this.#heads[id];
    if (!next) this.#bindings.link(id);
    this.#heads[id] = { entry, key, begin, limit: tokens.ids.length, anchor, next };
  }

  *find(input: string | LemmaText): Generator<Hit<T>> {
    if (this.#bindings.empty) return;
    const text = typeof input === 'string' ? new LemmaText(input) : input;
    const tokens = text.analyze(this.#dictionary);
    for (let i = 0; i < tokens.length; i++) {
      for (const id of this.#bindings.candidates(tokens[i]!.lemmas)) {
        for (let pattern = this.#heads[id]; pattern; pattern = pattern.next) {
          const match = this.#tokens.verify(pattern, this.#bindings, text.body, tokens, i);
          if (match) yield match;
        }
      }
    }
  }
}
