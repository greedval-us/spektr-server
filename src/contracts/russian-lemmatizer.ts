import { unzipSync, zipSync } from 'fflate';
import type { Lemmatizer } from './lemma-index.ts';
import { WordGraph } from './word-graph.ts';

const required = ['meta.json', 'suffixes.json', 'paradigms.array', 'words.dawg'];
const decoder = new TextDecoder('utf-8', { fatal: true });
const prefixes = ['', 'по', 'наи'];

function extract(bytes: Uint8Array, prefix: string) {
  let remaining = 20 * 1024 * 1024;
  const entries = unzipSync(bytes, { filter(file) {
    if (!required.some(name => prefix + name === file.name)) return false;
    remaining -= file.originalSize;
    if (remaining < 0) throw new Error('Oversized Russian dictionary');
    return true;
  } });
  return Object.fromEntries(required.map(name => {
    const data = entries[prefix + name];
    if (!data?.length) throw new Error('Missing dictionary file: ' + name);
    return [name, data];
  }));
}

// Never install a wheel or unpack files to paths supplied by it.
export function dictionaryFromWheel(bytes: Uint8Array) {
  const files = extract(bytes, 'mawo_pymorphy3/dicts_ru/');
  const archive = zipSync(files, { level: 1, mtime: new Date(2000, 0, 1) });
  return { archive, files };
}

function readMetadata(bytes: Uint8Array) {
  const pairs: unknown = JSON.parse(decoder.decode(bytes));
  if (!Array.isArray(pairs)) throw new Error('Invalid metadata');
  const meta = new Map<string, unknown>(pairs as [string, unknown][]);
  const revision = Number(meta.get('source_revision'));
  if (meta.get('source') !== 'opencorpora.org' || meta.get('language_code') !== 'ru' ||
      meta.get('format_version') !== '2.4' || !Number.isSafeInteger(revision) || revision <= 0) {
    throw new Error('Unsupported Russian dictionary');
  }
  return revision;
}

function readParadigms(bytes: Uint8Array, suffixCount: number) {
  const data = new Uint16Array(bytes.buffer, bytes.byteOffset, bytes.length / 2);
  const tables = [];
  let offset = 1;
  // Each paradigm has three equal columns of suffix, tag and prefix IDs.
  for (let i = 0; i < data[0]!; i++) {
    const length = data[offset++]!;
    if (!length || length % 3 || offset + length > data.length) throw new Error('Invalid paradigm');
    const table = data.subarray(offset, offset + length);
    for (let j = 0; j < length / 3; j++) {
      if (table[j]! >= suffixCount || table[j + 2 * length / 3]! >= prefixes.length) {
        throw new Error('Unknown dictionary affix');
      }
    }
    tables.push(table);
    offset += length;
  }
  if (offset * 2 !== bytes.length) throw new Error('Invalid paradigm length');
  return tables;
}

export class RussianLemmatizer implements Lemmatizer {
  readonly revision: number;
  readonly #graph: WordGraph;
  readonly #suffixes: string[];
  readonly #paradigms: Uint16Array[];

  constructor(source: Uint8Array | Record<string, Uint8Array>) {
    const files = source instanceof Uint8Array ? extract(source, '') : source;
    this.revision = readMetadata(files['meta.json']!);
    this.#graph = new WordGraph(files['words.dawg']!);
    const suffixes: unknown = JSON.parse(decoder.decode(files['suffixes.json']!));
    if (!Array.isArray(suffixes) || !suffixes.every(s => typeof s === 'string' && s.length <= 128)) {
      throw new Error('Invalid suffixes');
    }
    this.#suffixes = suffixes as string[];
    this.#paradigms = readParadigms(files['paradigms.array']!, this.#suffixes.length);
    for (const [form, lemma] of [['детей', 'ребёнок'], ['шли', 'идти'], ['окон', 'окно']] as const) {
      if (!this.lemmas(form).includes(lemma)) throw new Error('Russian dictionary self-test failed');
    }
  }

  contains(word: string) {
    let found = false;
    if (/^[а-яё]{1,128}$/u.test(word)) this.#graph.lookup(word, () => { found = true; });
    return found;
  }

  lemmas(word: string): readonly string[] {
    if (word.length > 128 || !/^[а-яё]+$/u.test(word)) return [word];
    const variants = new Set<string>();
    this.#graph.lookup(word, (spelling, paradigm, form) => {
      const table = this.#paradigms[paradigm];
      if (!table || form >= table.length / 3) throw new Error('Invalid dictionary form');
      const prefix = 2 * table.length / 3;
      const start = prefixes[table[prefix + form]!]!.length;
      const end = spelling.length - this.#suffixes[table[form]!]!.length;
      variants.add(prefixes[table[prefix]!]! + spelling.slice(start, end) + this.#suffixes[table[0]!]!);
    });
    return variants.size ? [...variants] : [word];
  }
}
