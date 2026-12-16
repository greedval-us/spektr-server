import { gunzipSync } from 'fflate';
import type { Lemmatizer } from './lemma-index.ts';

// Sorted Russian TSV. A letter fits in one byte after subtracting the
// Cyrillic block offset. Tabs and newlines sort before every letter.
const cyrillic = 0x400;
const tab = 9;
const newline = 10;
const first = 'а'.charCodeAt(0) - cyrillic;
const last = 'ё'.charCodeAt(0) - cyrillic;
const radix = last - first + 2;
const prefix = (a: number, b: number, c: number) =>
  ((a - first + 1) * radix + b - first + 1) * radix + (c === tab ? 0 : c - first + 1);

type Table = { date: string; data: Uint8Array; rows: Uint32Array; starts: Uint32Array };

export class Wiktionary implements Lemmatizer {
  readonly date: string;
  readonly #data: Uint8Array;
  readonly #rows: Uint32Array;
  readonly #starts: Uint32Array;

  constructor(source: Uint8Array | Table) {
    const table = source instanceof Uint8Array ? Wiktionary.prepare(source) : source;
    this.date = table.date;
    this.#data = table.data;
    this.#rows = table.rows;
    this.#starts = table.starts;
    if (!this.lemmas('нейросетями').includes('нейросеть') || !this.lemmas('маркетплейсах').includes('маркетплейс')) {
      throw new Error('Invalid Wiktionary supplement');
    }
  }

  // The updater can transfer these buffers from its worker without copying
  // or decompressing the archive on the message processing thread.
  static prepare(archive: Uint8Array): Table {
    const size = new DataView(archive.buffer, archive.byteOffset, archive.length).getUint32(archive.length - 4, true);
    if (size < 1 || size > 100_000_000) throw new Error('Unexpected Wiktionary size');
    const bytes = gunzipSync(archive, { out: new Uint8Array(size) });
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (!/^\d{4}-\d{2}-\d{2}\n/.test(text) || !text.endsWith('\n')) throw new Error('Invalid Wiktionary header');
    const date = text.slice(0, 10);
    const data = new Uint8Array(text.length - 11);
    let rows = 0;
    for (let i = 0; i < data.length; i++) {
      const code = text.charCodeAt(i + 11);
      if (code === newline) rows++;
      else if (code !== tab && (code < 0x430 || (code > 0x44f && code !== 0x451))) {
        throw new Error('Invalid Wiktionary character');
      }
      data[i] = code; // Uint8Array retains the low byte.
    }
    if (rows > 3_000_000) throw new Error('Too many Wiktionary forms');
    const offsets = new Uint32Array(rows);
    const starts = new Uint32Array(radix ** 3 + 1);
    let next = 0;
    let start = 0;
    for (let row = 0; row < rows; row++) {
      const end = data.indexOf(newline, start);
      const key = prefix(data[start]!, data[start + 1]!, data[start + 2]!);
      if (end - start < 5 || key < next - 1 || key < 0) throw new Error('Invalid Wiktionary row');
      offsets[row] = start;
      while (next <= key) starts[next++] = row;
      start = end + 1;
    }
    starts.fill(rows, next);
    return { date, data, rows: offsets, starts };
  }

  #compare(row: number, word: string) {
    const start = this.#rows[row]!;
    for (let i = 0; i < word.length; i++) {
      const diff = this.#data[start + i]! + cyrillic - word.charCodeAt(i);
      if (diff) return diff;
    }
    return this.#data[start + word.length]! - tab;
  }

  lemmas(word: string) {
    if (word.length < 2 || word.length > 80) return [];
    const key = prefix(word.charCodeAt(0) - cyrillic, word.charCodeAt(1) - cyrillic,
      word.length > 2 ? word.charCodeAt(2) - cyrillic : tab);
    let lo = this.#starts[key]!;
    const limit = this.#starts[key + 1]!;
    let hi = limit;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.#compare(mid, word) < 0) lo = mid + 1;
      else hi = mid;
    }
    const result = [];
    while (lo < limit && this.#compare(lo, word) === 0) {
      let lemma = '';
      const end = (this.#rows[lo + 1] ?? this.#data.length) - 1;
      for (let i = this.#rows[lo]! + word.length + 1; i < end; i++) {
        lemma += String.fromCharCode(this.#data[i]! + cyrillic);
      }
      result.push(lemma);
      lo++;
    }
    return result;
  }
}
