import { createHash } from 'node:crypto';
import { parentPort, workerData } from 'node:worker_threads';
import { Readable } from 'node:stream';
import { readFile } from 'node:fs/promises';
import { RussianLemmatizer } from '../../contracts/russian-lemmatizer.ts';
import { Wiktionary } from '../../contracts/wiktionary.ts';
import { WikiBuilder } from './wiki-builder.ts';

const endpoint = 'https://kaikki.org/ruwiktionary/raw-wiktextract-data.jsonl.gz';
const maxSize = 512 * 1024 * 1024;

async function update(previous: string) {
  const response = await fetch(endpoint, {
    redirect: 'error', signal: AbortSignal.timeout(45 * 60_000),
    headers: { 'If-Modified-Since': new Date(previous + 'T23:59:59Z').toUTCString() },
  });
  if (response.status === 304) return null;
  if (!response.ok || !response.body) throw new Error('Wiktionary unavailable');
  const date = new Date(response.headers.get('last-modified') ?? '').toISOString().slice(0, 10);
  if (date <= previous) {
    await response.body.cancel();
    return null;
  }
  const expected = Number(response.headers.get('content-length'));
  if (expected > maxSize) throw new Error('Wiktionary archive too large');
  async function* chunks(body: NonNullable<Response['body']>) {
    let total = 0;
    for await (const chunk of body) {
      total += chunk.length;
      if (total > maxSize) throw new Error('Wiktionary archive exceeds limit');
      yield chunk;
    }
    if (expected && total !== expected) throw new Error('Incomplete Wiktionary download');
  }
  // Use the bundled vocabulary as the stable baseline across independent updates.
  const base = new RussianLemmatizer(await readFile(new URL('../../contracts/russian.zip', import.meta.url)));
  return new WikiBuilder(base).build(Readable.from(chunks(response.body)), date);
}

const archive = await update(workerData as string);
if (archive) {
  const table = Wiktionary.prepare(archive);
  const hash = createHash('sha256').update(archive).digest('hex');
  parentPort?.postMessage({ archive, table, hash }, [
    archive.buffer as ArrayBuffer,
    table.data.buffer as ArrayBuffer, table.rows.buffer as ArrayBuffer, table.starts.buffer as ArrayBuffer,
  ]);
} else parentPort?.postMessage(null);
