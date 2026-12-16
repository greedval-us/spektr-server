import { createGunzip, gzipSync } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import type { RussianLemmatizer } from '../../contracts/russian-lemmatizer.ts';

const parts = new Set(['noun', 'adj', 'verb', 'name', 'num', 'pron', 'participle']);
const spelling = (word: string) => word.toLowerCase().normalize('NFD').replace(/[\u0300\u0301]/gu, '').normalize('NFC');
type Entry = { word?: string; lang_code?: string; pos?: string; forms?: { form?: string; tags?: string[] }[] };

// Only materialize inflections absent from the base vocabulary. Keep the
// compressed download and 2+ GB of JSONL out of the server's main thread.
export class WikiBuilder {
  readonly #base: Pick<RussianLemmatizer, 'contains'>;
  readonly #rows = new Set<string>();

  constructor(base: Pick<RussianLemmatizer, 'contains'>) { this.#base = base; }

  add(entry: Entry) {
    if (entry.lang_code !== 'ru' || !parts.has(entry.pos ?? '') || !entry.word || !entry.forms) return;
    const lemma = spelling(entry.word);
    if (!/^[а-яё]{2,80}$/u.test(lemma) || this.#base.contains(lemma)) return;
    for (const { form, tags } of entry.forms) {
      if (!form || !tags?.length || tags.includes('romanization')) continue;
      const word = spelling(form);
      if (word !== lemma && /^[а-яё]{2,80}$/u.test(word)) this.#rows.add(word + '\t' + lemma);
    }
    if (this.#rows.size > 3_000_000) throw new Error('Too many Wiktionary forms');
  }

  async build(input: Readable, date: string) {
    let size = 0;
    let tail = '';
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const consume = (line: string) => {
      if (line.includes('"ru"')) this.add(JSON.parse(line) as Entry);
    };
    await pipeline(input, createGunzip(), async source => {
      for await (const bytes of source as AsyncIterable<Uint8Array>) {
        size += bytes.length;
        if (size > 4_000_000_000) throw new Error('Wiktionary exceeds size limit');
        const lines = (tail + decoder.decode(bytes, { stream: true })).split('\n');
        tail = lines.pop()!;
        if (tail.length > 8_000_000) throw new Error('Oversized Wiktionary row');
        for (const line of lines) consume(line);
      }
      consume(tail + decoder.decode());
    });
    const rows = [...this.#rows].sort();
    const plain = date + '\n' + rows.join('\n') + '\n';
    return gzipSync(plain, { level: 6 });
  }
}
