import assert from 'node:assert/strict';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { setImmediate } from 'node:timers/promises';
import { createCatalogIndex } from '../src/modules/rules/domain/index.js';
import { primary, wiki } from '../src/config/dictionary.ts';
import { Dictionaries } from '../src/modules/dictionary/dictionaries.ts';
import { RussianLemmatizer } from '../src/contracts/russian-lemmatizer.ts';
import { PersonalDictionary } from '../src/contracts/vocabulary.ts';

const count = Number(process.argv[2] ?? 50_000);
assert.ok(Number.isSafeInteger(count) && count > 0 && count <= 1_000_000);

function code(n) {
  return 'сц' + String.fromCharCode(...[0, 5, 10, 15].map(shift => 1072 + ((n >> shift) & 31)));
}

const rows = Array.from({ length: count }, (_, i) => ({
  ruleId: String(i + 1), collectionId: '1', priority: 1, kind: 'phrase',
  value: 'строительство объекта ' + code(i),
}));

function heap() {
  global.gc?.();
  return Math.round(process.memoryUsage().heapUsed / 1024 / 1024);
}

const source = { current: primary.current, archive: primary.archive, hash: primary.hash };
const dictionaries = new Dictionaries(source, wiki);
async function memory() {
  // The backing stores used for archive decompression are released separately
  // from the JS heap. Let their finalizers run before sampling both pools.
  global.gc?.();
  await setImmediate();
  global.gc?.();
  const { heapUsed, arrayBuffers } = process.memoryUsage();
  return { heapUsed, arrayBuffers };
}
const before = await memory();
const started = performance.now();
const index = createCatalogIndex(rows, dictionaries);
const buildMs = performance.now() - started;
const after = await memory();
const heapMiB = (after.heapUsed - before.heapUsed) / 1048576;
const buffersMiB = (after.arrayBuffers - before.arrayBuffers) / 1048576;
console.log({ count, buildMs, heapMiB, buffersMiB, indexMiB: heapMiB + buffersMiB,
  rssMiB: Math.round(process.memoryUsage().rss / 1048576) });

function run(name, samples, makeText, expected) {
  const times = [];
  let total = 0;
  for (let i = -50; i < samples; i++) {
    const message = { text: makeText(Math.abs(i)) };
    const start = performance.now();
    const hits = index.match(message);
    const elapsed = performance.now() - start;
    assert.equal(hits.length, expected);
    if (expected) assert.equal(hits[0].ruleId, String(Math.abs(i) % count + 1));
    if (i >= 0) {
      times.push(elapsed);
      total += elapsed;
    }
  }
  times.sort((a, b) => a - b);
  const percentile = p => Number(times[Math.floor(p * samples)].toFixed(4));
  console.log({ name, samples, perSecond: Math.round(samples * 1000 / total),
    p50ms: percentile(.5), p95ms: percentile(.95), p99ms: percentile(.99), maxMs: times.at(-1) });
}

run('ordinary', 10000, i => 'Вчера в городе закончили работы по ремонту школы номер ' + i, 0);
run('unseen', 4000, i => Array.from({ length: 10 }, (_, j) => code(count + i * 10 + j)).join(' '), 0);
run('common miss', 300, () => 'Обсуждаем строительство объектов завтра на заседании', 0);
run('inflected hit', 300, i => 'Новости о строительстве объектов ' + code(i % count), 1);
run('repeated', 50, () => 'Строительство объектов завтра. '.repeat(10), 0);

const edit = performance.now();
dictionaries.setPersonal(new PersonalDictionary([{ lemma: 'тест', forms: ['тестик'] }]));
const published = performance.now();
assert.equal(index.match({ text: 'О строительстве объектов ' + code(0) }).length, 1);
console.log({ publishMs: published - edit, firstMatchAfterEditMs: performance.now() - published });

// Replace the entire primary instance with a fresh copy of the same archive
// so results stay comparable. Time activation separately from preparation.
source.current = new RussianLemmatizer(source.archive);
const message = { text: 'Новости о строительстве объектов ' + code(0) };
const previous = dictionaries.current;
const swapStart = performance.now();
const activation = dictionaries.activate();
let lastTick = swapStart;
let longestTickMs = 0;
let inFlight = 0;
while (dictionaries.current === previous) {
  assert.equal(index.match(message)[0].ruleId, '1');
  inFlight++;
  await setImmediate();
  const now = performance.now();
  longestTickMs = Math.max(longestTickMs, now - lastTick);
  lastTick = now;
}
await activation;
const switched = performance.now();
const first = index.match(message);
const firstAfterSourceSwitchMs = performance.now() - switched;
assert.equal(first[0].ruleId, '1');
console.log({ prepareAndSwitchMs: switched - swapStart, inFlight, longestTickMs, firstAfterSourceSwitchMs });

// Optional sustained CPU load, with a yield every 128 messages. No network,
// database or queue latency is included in the matcher measurements.
const batches = Number(process.argv[3] ?? 0);
if (batches) {
  assert.ok(Number.isSafeInteger(batches) && batches > 0);
  const delay = monitorEventLoopDelay({ resolution: 1 });
  const heapBefore = heap();
  delay.enable();
  const start = performance.now();
  let slowest = 0;
  for (let batch = 0; batch < batches; batch++) {
    await setImmediate();
    const tick = performance.now();
    for (let j = 0; j < 128; j++) {
      const id = (batch * 128 + j) % count;
      const text = [
        'Идёт обсуждение строительства объектов ' + code(id),
        'Новости города и области за неделю. '.repeat(10),
        'К строительству объектов приступят в июне. '.repeat(5),
        'Сегодня в сети обсуждают ' + code(count + batch * 128 + j),
      ][j % 4];
      const matches = index.match({ text });
      assert.equal(matches.length, j % 4 === 0 ? 1 : 0);
      if (matches.length) assert.equal(matches[0].ruleId, String(id + 1));
    }
    slowest = Math.max(slowest, performance.now() - tick);
  }
  await setImmediate();
  delay.disable();
  const seconds = (performance.now() - start) / 1000;
  console.log({ messages: batches * 128, seconds, perSecond: Math.round(batches * 128 / seconds),
    loopP99ms: delay.percentile(99) / 1e6, longestBatchMs: slowest, heapBefore, heapAfter: heap() });
}
