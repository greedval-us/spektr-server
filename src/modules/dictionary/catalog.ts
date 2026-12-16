import type { Pool } from 'pg';
import type { DictionaryEdit } from '../../../.cache/grpc/spektr/v1/DictionaryEdit.js';
import { failure } from '../../errors.js';
import { PersonalDictionary, maxEntries, type Entry } from '../../contracts/vocabulary.ts';
import type { Dictionaries } from './dictionaries.ts';

type Row = { revision: string; entries: Entry[] };
const normalize = (value: string) => value.trim().normalize('NFC').toLowerCase();

export class DictionaryCatalog {
  readonly #pool: Pool;
  readonly #sources: Dictionaries;
  #row: Row = { revision: '0', entries: [] };

  constructor(pool: Pool, sources: Dictionaries) {
    this.#pool = pool;
    this.#sources = sources;
  }

  #publish(row: Row) {
    if (BigInt(row.revision) > BigInt(this.#row.revision)) {
      this.#sources.setPersonal(new PersonalDictionary(row.entries));
      this.#row = row;
    }
    return { ...this.#row, ...this.#sources.versions() };
  }

  async read() {
    const { rows } = await this.#pool.query<Row>(
      'SELECT revision::text, entries FROM custom_dictionary WHERE revision > $1', [this.#row.revision]);
    return this.#publish(rows[0] ?? this.#row);
  }

  async save({ revision, lemma = '', forms = [], remove = false }: DictionaryEdit) {
    if (!revision || !/^[1-9]\d{0,18}$/.test(revision)) throw failure('INVALID_ARGUMENT');
    const state = await this.read();
    if (revision !== state.revision) throw failure('ABORTED');
    const key = normalize(lemma);
    const entries = state.entries.filter(entry => entry.lemma !== key);
    if (remove && entries.length === state.entries.length) throw failure('NOT_FOUND');
    if (!remove) entries.push({ lemma: key, forms: forms.map(normalize) });
    if (entries.length > maxEntries) throw failure('RESOURCE_EXHAUSTED');
    try { new PersonalDictionary(entries); }
    catch { throw failure('INVALID_ARGUMENT'); }
    entries.sort((a, b) => a.lemma.localeCompare(b.lemma, 'ru'));
    const result = await this.#pool.query<Row>(
      'UPDATE custom_dictionary SET revision=revision+1, entries=$1 WHERE revision=$2 RETURNING revision::text, entries',
      [JSON.stringify(entries), revision]);
    if (!result.rows[0]) throw failure('ABORTED');
    return this.#publish(result.rows[0]);
  }

  readPart(hash: string, offset: number) {
    const archive = this.#sources.archive(hash);
    if (!archive) throw failure('ABORTED');
    if (!Number.isInteger(offset) || offset < 0 || offset >= archive.length) throw failure('INVALID_ARGUMENT');
    const data = Buffer.from(archive.subarray(offset, offset + 1024 * 1024));
    return { data, more: offset + data.length < archive.length };
  }
}
