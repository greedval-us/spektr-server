import assert from 'node:assert/strict';
import test from 'node:test';
import { GlobalPace } from '../src/telegram/global-pace.ts';

test('duplicate identity, isolated incidents and expired traffic do not amplify global backoff', () => {
  const pace = new GlobalPace(300, true);
  for (let i = 0; i < 100; i++) pace.started(i * 300);
  pace.flood('a', 30000);
  pace.flood('a', 31000);
  assert.equal(pace.gapMs(31000), 300);
  pace.flood('b', 61000);
  assert.equal(pace.gapMs(61000), 300);
  pace.flood('c', 62000);
  assert.equal(pace.gapMs(62000), 375);
});

test('each additional affected account raises the gap up to a cap, then it decays in steps', () => {
  const pace = new GlobalPace(300, true);
  for (let i = 0; i < 10; i++) {
    const at = i * 1000;
    pace.started(at);
    pace.flood(String(i), at);
    assert.equal(pace.gapMs(at), Math.min(600, 300 + i * 75));
  }
  assert.equal(pace.nextAt(9000), 9600);
  assert.equal(pace.gapMs(38999), 600);
  for (const [now, gap] of [[39000, 525], [54000, 450], [69000, 375], [84000, 300]]) {
    assert.equal(pace.gapMs(now), gap);
  }
  pace.started(100000);
  assert.equal(pace.nextAt(100000), 100300);
});

test('a new cluster during recovery holds the current delay and never decreases it', () => {
  const pace = new GlobalPace(300, true);
  for (let i = 0; i < 5; i++) pace.flood(String(i), 0);
  pace.flood('new-1', 31000);
  pace.flood('new-2', 32000);
  assert.equal(pace.gapMs(61000), 525);
  assert.equal(pace.gapMs(62000), 450);
});

test('fixed mode and a stricter custom floor are preserved under prolonged traffic', () => {
  for (const adaptive of [true, false]) {
    const pace = new GlobalPace(700, adaptive);
    let now = 0;
    for (let i = 0; i < 500; i++) {
      pace.started(now);
      if (i % 3 === 0) pace.flood(String(i), now);
      const next = pace.nextAt(now);
      assert.ok(next - now >= 700);
      if (!adaptive) assert.equal(next - now, 700);
      now = next;
    }
  }
});
