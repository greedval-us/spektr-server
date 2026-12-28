import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { LocalEditJournal } from '../src/modules/matches/infrastructure/local/edit-journal.ts';
import { RecoverableReplies } from '../src/modules/matches/application/recoverable-replies.ts';

const user = '9007199254740993';
const edit = { chatId: '-1001234567890', messageId: 17, parentId: 15, rootId: 8, edited: true, editPts: 51 };

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'spektr-edits-'));
  const journals = [];
  t.after(async () => {
    for (const journal of journals) await journal.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 4 });
  });
  t.journals = journals;
  return dir;
}

async function open(t, dir, enqueue) {
  const journal = new LocalEditJournal(dir);
  t.journals.push(journal);
  await journal.open();
  const queue = new RecoverableReplies({ enqueue, async due() { return []; } }, journal, 128);
  return { journal, queue };
}

test('a process exit before capture commit leaves only edit coordinates for the verified identity', async t => {
  const dir = await fixture(t);
  const source = new URL('../src/modules/matches/infrastructure/local/edit-journal.ts', import.meta.url);
  const script = `
    import { LocalEditJournal } from '${source.href}';
    const journal = new LocalEditJournal(process.argv[1]);
    await journal.open();
    await journal.record('${user}', { ...${JSON.stringify(edit)}, text: 'sensitive text' }, false);
    process.exit(0);`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, dir], { encoding: 'utf8', timeout: 10000 });
  assert.equal(child.status, 0, child.stderr);
  const saved = [];
  const { queue } = await open(t, dir, async (...args) => saved.push(args));
  await queue.due('42');
  assert.deepEqual(saved, []);
  await queue.due(user);
  await queue.due(user);
  assert.deepEqual(saved, [[user, edit]]);
});

test('a failed transfer survives reopening and successful neighbours are acknowledged independently', async t => {
  const dir = await fixture(t);
  const { queue, journal } = await open(t, dir, async (_, row) => {
    if (row.messageId === 17) throw Error('postgres offline');
  });
  await queue.enqueue(user, edit);
  await queue.enqueue(user, { ...edit, messageId: 18 });
  await assert.rejects(queue.due(user), /postgres offline/);
  await journal.close();
  const saved = [];
  const reopened = await open(t, dir, async (_, row) => saved.push(row));
  await reopened.queue.due(user);
  assert.deepEqual(saved, [edit]);
});

test('in-flight edits stay private to the live handler and a late completion cannot erase a newer revision', async t => {
  const dir = await fixture(t);
  const saved = [];
  const { queue } = await open(t, dir, async (_, row) => saved.push(row));
  const first = await queue.beginEdit(user, edit);
  await queue.due(user);
  assert.deepEqual(saved, []);
  await queue.enqueue(user, { ...edit, editPts: 55 });
  await queue.enqueue(user, { ...edit, editPts: 53 });
  await first.finish(false);
  await queue.due(user);
  assert.deepEqual(saved, [{ ...edit, editPts: 55 }]);
});

test('an edit received during a transfer is still available after the old revision commits', async t => {
  const dir = await fixture(t);
  const saved = [];
  const reached = Promise.withResolvers();
  const commit = Promise.withResolvers();
  const { queue } = await open(t, dir, async (_, item) => {
    saved.push(item.editPts);
    reached.resolve();
    await commit.promise;
  });
  await queue.enqueue(user, edit);
  const transfer = queue.due(user);
  await reached.promise;
  await queue.enqueue(user, { ...edit, editPts: 52 });
  commit.resolve();
  await transfer;
  await queue.due(user);
  assert.deepEqual(saved, [51, 52]);
});

test('an unavailable local disk falls back to PostgreSQL and leaves its existing retries readable', async t => {
  const log = t.mock.method(console, 'error', () => {});
  const saved = [];
  const failed = async () => { throw Error('private file name'); };
  const queue = new RecoverableReplies({
    async enqueue(_, row) { saved.push(row.editPts); },
    async due() { return [edit]; },
  }, { record: failed, pending: failed }, 128);
  const receipt = await queue.beginEdit(user, edit);
  await receipt.finish(true);
  const writes = Array.from({ length: 500 }, (_, i) => queue.enqueue(user, { ...edit, editPts: 600 - i }));
  assert.equal(new Set(writes).size, 1);
  await Promise.all(writes);
  assert.deepEqual(saved, [51, 600]);
  assert.deepEqual(await queue.due(user), [edit]);
  assert.equal(log.mock.callCount(), 1);
  assert.doesNotMatch(log.mock.calls[0].arguments[0], /private file name/);
});

test('the edit journal preserves the next retry deadline and only merges coordinates from the newest edit', async t => {
  const readable = new Set([edit.chatId]);
  const queue = new RecoverableReplies({
    async nextDelay(id, chats) {
      assert.equal(id, user);
      assert.equal(chats, readable);
      return 45000;
    },
  }, {}, 10);
  assert.equal(await queue.nextDelay(user,readable),45000);
  const saved = [];
  const local = await open(t,await fixture(t),async (_,row)=>saved.push(row));
  const fresh = { chatId: edit.chatId, messageId: edit.messageId, edited: true, editPts: 54 };
  await Promise.all([edit, fresh, {...edit, editPts:53}].map(row=>local.queue.enqueue(user,row)));
  await local.queue.due(user);
  assert.deepEqual(saved,[fresh]);
});
