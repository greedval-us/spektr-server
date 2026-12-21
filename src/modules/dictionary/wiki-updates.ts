import { createHash, randomUUID } from 'node:crypto';
import { readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { Wiktionary } from '../../contracts/vocabulary.ts';

type Download = Uint8Array | { archive: Uint8Array; hash?: string; table: ReturnType<typeof Wiktionary.prepare> } | null;
const limit = 16 * 1024 * 1024;
export const digest = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

export class WikiUpdates {
  #worker?: Worker;
  #timer?: NodeJS.Timeout;
  #stopped = false;
  #pending: Promise<boolean> | undefined;
  #snapshot;

  readonly #heapMb: number;

  constructor(archive: Uint8Array, heapMb: number) {
    this.#heapMb = heapMb;
    this.#snapshot = { archive, hash: digest(archive), current: new Wiktionary(archive) };
  }

  get current() { return this.#snapshot.current; }
  get hash() { return this.#snapshot.hash; }
  get archive() { return this.#snapshot.archive; }

  async start(directory: string, notify: (date: string) => void | Promise<void>, failed: () => void) {
    const file = join(directory, 'wiktionary-ru.bin');
    await this.restore(file);
    if (this.#stopped || process.env.SPEKTR_DICTIONARY_UPDATES === '0') return;
    const check = () => {
      void this.refresh(file).then(changed => {
        if (changed) return notify(this.current.date);
      }).catch(() => { if (!this.#stopped) failed(); });
    };
    check();
    this.#timer = setInterval(check, 86_400_000);
    this.#timer.unref();
  }

  stop() {
    this.#stopped = true;
    clearInterval(this.#timer);
    void this.#worker?.terminate();
  }

  async restore(file: string) {
    try {
      if ((await stat(file)).size > limit + 64) return false;
      const bytes = await readFile(file);
      const archive = bytes.subarray(64);
      const hash = digest(archive);
      if (hash !== bytes.toString('ascii', 0, 64)) return false;
      const current = new Wiktionary(archive);
      if (current.date <= this.current.date) return false;
      this.#snapshot = { archive, current, hash };
      return true;
    } catch { return false; }
  }

  #fetch = (date: string) => new Promise<Download>((resolve, reject) => {
    const worker = this.#worker = new Worker(new URL('./wiki-worker.ts', import.meta.url), {
      workerData: date, resourceLimits: { maxOldGenerationSizeMb: this.#heapMb },
    });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', () => reject(new Error('Wiktionary worker stopped')));
  });

  refresh(file: string, fetchArchive = this.#fetch) {
    return this.#pending ??= this.#refresh(file, fetchArchive).finally(() => { this.#pending = undefined; });
  }

  async #refresh(file: string, fetchArchive: (date: string) => Promise<Download>) {
    const result = await fetchArchive(this.current.date);
    if (!result || this.#stopped) return false;
    const archive = result instanceof Uint8Array ? result : result.archive;
    if (archive.length > limit) throw new Error('Oversized Wiktionary supplement');
    const current = new Wiktionary(result instanceof Uint8Array ? archive : result.table);
    if (current.date <= this.current.date) return false;
    const hash = result instanceof Uint8Array ? digest(archive) : result.hash ?? digest(archive);
    const temp = file + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temp, [Buffer.from(hash), archive], { flag: 'wx', mode: 0o600, flush: true });
      await rename(temp, file);
    } finally { await unlink(temp).catch(() => {}); }
    this.#snapshot = { archive, current, hash };
    return true;
  }
}
