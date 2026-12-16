import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { type dictionaryFromWheel, RussianLemmatizer } from '../../contracts/russian-lemmatizer.ts';

const registry = 'https://pypi.org/pypi/mawo-pymorphy3/json';
const bundledWheel = '00dd18458b42959949424424a8c8d4c3782f0180ea8ea1468ea25ae419a574c5';
const day = 86_400_000;
const maxArchive = 16 * 1024 * 1024;
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest();
type Release = { url: string; sha256: string };
type Request = (url: string, signal: AbortSignal, maxBytes: number) => Promise<Uint8Array>;

async function download(url: string, signal: AbortSignal, maxBytes: number) {
  const response = await fetch(url, { signal, redirect: 'error' });
  if (!response.ok || !response.body) throw new Error('Dictionary HTTP ' + response.status);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('Dictionary download too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function release(bytes: Uint8Array): Release {
  const manifest = JSON.parse(new TextDecoder().decode(bytes)) as {
    info: { version: string };
    urls: { url: string; filename: string; packagetype: string; yanked: boolean; digests: { sha256: string } }[];
  };
  const version = manifest.info.version;
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Unsupported MAWO version');
  const wheel = manifest.urls.find(file => !file.yanked && file.packagetype === 'bdist_wheel' &&
    file.filename.startsWith('mawo_pymorphy3-' + version + '-') && file.filename.endsWith('-none-any.whl'));
  if (!wheel || !/^[a-f0-9]{64}$/.test(wheel.digests.sha256)) throw new Error('Unsupported PyPI release');
  const url = new URL(wheel.url);
  if (url.origin !== 'https://files.pythonhosted.org' || !url.pathname.endsWith('/' + wheel.filename)) {
    throw new Error('Unexpected dictionary source');
  }
  return { url: url.href, sha256: wheel.digests.sha256 };
}

type Prepared = ReturnType<typeof dictionaryFromWheel> & { checksum: Uint8Array };

function prepare(wheel: Uint8Array, sha256: string, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<Prepared>((resolve, reject) => {
    const worker = new Worker(new URL('./primary-worker.ts', import.meta.url), { workerData: { wheel, sha256 } });
    const stop = () => { void worker.terminate(); };
    signal.addEventListener('abort', stop, { once: true });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', () => {
      signal.removeEventListener('abort', stop);
      reject(new Error('Dictionary worker stopped'));
    });
  });
}

export class DictionaryUpdates {
  readonly #request: Request;
  readonly #stop = new AbortController();
  #timer: NodeJS.Timeout | undefined;
  #active: RussianLemmatizer;
  #archive: Uint8Array;
  #hash: string;
  #pending: Promise<boolean> | undefined;

  constructor(bundled: Uint8Array, request: Request = download) {
    this.#archive = bundled;
    this.#hash = hash(bundled).toString('hex');
    this.#active = new RussianLemmatizer(bundled);
    this.#request = request;
  }

  static async bundled() {
    return new DictionaryUpdates(await readFile(new URL('../../contracts/russian.zip', import.meta.url)));
  }

  get current() { return this.#active; }
  get hash() { return this.#hash; }
  get archive() { return this.#archive; }

  async restore(file: string) {
    try {
      if ((await stat(file)).size > maxArchive) return false;
      const bytes = await readFile(file);
      const archive = bytes.subarray(32);
      if (!hash(archive).equals(bytes.subarray(0, 32))) return false;
      const candidate = new RussianLemmatizer(archive);
      if (candidate.revision <= this.current.revision) return false;
      this.#archive = archive;
      this.#hash = bytes.toString('hex', 0, 32);
      this.#active = candidate;
      return true;
    } catch {
      // First run, incompatible cache or interrupted disk write: keep the bundled data.
      return false;
    }
  }

  async start(directory: string, changed: (revision: number) => void | Promise<void>, failed: () => void) {
    const file = join(directory, 'opencorpora-ru.bin');
    await this.restore(file);
    if (this.#stop.signal.aborted || process.env.SPEKTR_DICTIONARY_UPDATES === '0') return;
    const check = () => {
      void this.refresh(file).then(updated => {
        if (updated) return changed(this.current.revision);
      }).catch(() => { if (!this.#stop.signal.aborted) failed(); });
    };
    check();
    this.#timer = setInterval(check, day);
    this.#timer.unref();
  }

  stop() {
    clearInterval(this.#timer);
    this.#stop.abort();
  }

  refresh(file: string) {
    return this.#pending ??= this.#refresh(file).finally(() => { this.#pending = undefined; });
  }

  async #refresh(file: string) {
    const signal = AbortSignal.any([this.#stop.signal, AbortSignal.timeout(120_000)]);
    const next = release(await this.#request(registry, signal, 1024 * 1024));
    if (next.sha256 === bundledWheel) return false;
    const receipt = file + '.sha256';
    const fingerprint = () => next.sha256 + ':' + this.#hash;
    if (await readFile(receipt, 'utf8').catch(() => '') === fingerprint()) return false;
    const wheel = await this.#request(next.url, signal, maxArchive);
    const { archive, files, checksum } = await prepare(wheel, next.sha256, signal);
    const candidate = new RussianLemmatizer(files);
    if (candidate.revision <= this.current.revision) {
      await writeFile(receipt, fingerprint()).catch(() => {});
      return false;
    }
    if (archive.length + 32 > maxArchive) {
      throw new Error('Inconsistent dictionary package');
    }
    await mkdir(dirname(file), { recursive: true });
    const temp = file + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temp, [checksum, archive], { flag: 'wx', mode: 0o600, signal, flush: true });
      signal.throwIfAborted();
      await rename(temp, file);
    } finally {
      await unlink(temp).catch(() => {});
    }
    this.#archive = archive;
    this.#hash = Buffer.from(checksum).toString('hex');
    this.#active = candidate;
    await writeFile(receipt, fingerprint()).catch(() => {});
    return true;
  }
}
