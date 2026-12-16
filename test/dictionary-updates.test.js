import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { unzipSync, zipSync } from 'fflate';
import { DictionaryUpdates } from '../src/modules/dictionary/dictionary-updates.ts';
import { Dictionaries } from '../src/modules/dictionary/dictionaries.ts';
import { createPhraseIndex } from '../src/modules/rules/domain/phrase-index.ts';

const bundled = await readFile(new URL('../src/contracts/russian.zip', import.meta.url));
const original = new DictionaryUpdates(bundled);
const revision = original.current.revision;

function manifest(number, wheel, origin = 'https://files.pythonhosted.org') {
  const version = '1.0.' + number;
  const filename = 'mawo_pymorphy3-' + version + '-py3-none-any.whl';
  return Buffer.from(JSON.stringify({ info: { version }, urls: [{
    filename, url: origin + '/' + filename, packagetype: 'bdist_wheel', yanked: false,
    digests: { sha256: createHash('sha256').update(wheel).digest('hex') },
  }] }));
}

function newerWheel() {
  const files = unzipSync(bundled);
  const meta = new Map(JSON.parse(new TextDecoder().decode(files['meta.json'])));
  meta.set('source_revision', String(revision + 1));
  files['meta.json'] = Buffer.from(JSON.stringify([...meta]));
  const data = Object.fromEntries(Object.entries(files).map(([name, bytes]) => ['mawo_pymorphy3/dicts_ru/' + name, bytes]));
  return zipSync({ ...data, 'package.py': Buffer.from('untrusted') }, { level: 1 });
}

test('upgrades once, caches only dictionary data, restores offline and rejects broken cache', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'spektr-test-dict-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'dict.bin');
  const wheel = newerWheel();
  let downloads = 0;
  const updates = new DictionaryUpdates(bundled, async url => {
    if (url.startsWith('https://pypi.org/')) return manifest(revision + 1, wheel);
    downloads++;
    return wheel;
  });
  const refresh = updates.refresh(file);
  assert.equal(updates.refresh(file), refresh);
  assert.equal(await refresh, true);
  assert.equal(await updates.refresh(file), false);
  assert.equal(downloads, 1);
  assert.equal(updates.current.revision, revision + 1);
  assert.deepEqual(Object.keys(unzipSync(updates.archive)).sort(), ['meta.json', 'paradigms.array', 'suffixes.json', 'words.dawg']);
  const restart = new DictionaryUpdates(bundled);
  assert.equal(await restart.restore(file), true);
  assert.equal(restart.current.revision, revision + 1);
  assert.ok(restart.current.lemmas('людьми').includes('человек'));
  const damaged = await readFile(file);
  damaged[55] ^= 1;
  await writeFile(file, damaged);
  assert.equal(await original.restore(file), false);
  assert.equal(original.current.revision, revision);
});

test('a failed, untrusted, stale or incompatible update never replaces the active dictionary', async () => {
  const broken = Buffer.from('invalid wheel');
  let reply;
  const updates = new DictionaryUpdates(bundled, async url => {
    if (!url.startsWith('https://pypi.org/')) return broken;
    if (!reply) throw new Error('offline');
    return reply;
  });
  const active = updates.current;
  await assert.rejects(updates.refresh('unused'), /offline/);
  reply = manifest(revision + 1, broken, 'https://example.com');
  await assert.rejects(updates.refresh('unused'), /source/);
  reply = manifest(revision + 1, Buffer.from('expected'));
  await assert.rejects(updates.refresh('unused'), /checksum/);
  reply = manifest(revision + 1, broken);
  await assert.rejects(updates.refresh('unused'));
  assert.equal(updates.current, active);
});

test('a live rule index reanalyzes existing rules as well as messages after a dictionary switch', async () => {
  const source = { current: { lemmas: word => [word] }, archive: Buffer.alloc(0) };
  const dictionaries = new Dictionaries(source, { current: { lemmas: () => [] }, archive: Buffer.alloc(0) });
  const entry = { key: 'маленький ребёнок' };
  const search = createPhraseIndex([entry], dictionaries);
  const body = 'маленькие дети';
  assert.equal(search(body).size, 0);
  source.current = original.current;
  await dictionaries.activate();
  assert.deepEqual(search(body).get(entry), { start: 0, end: body.length });
});
