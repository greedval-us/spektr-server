import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createPool, migrate } from '../src/db/index.js';
import { createTargetService, parseTargetReference } from '../src/db/targets.js';
import { formatInviteLink } from '../src/modules/targets/domain/reference.ts';

test('normalizes Telegram public links and retains case in private invitations', () => {
  for (const reference of ['@Public_News', ' https://t.me/Public_News/ ', 't.me/Public_News', 'http://telegram.me/Public_News',
    'telegram.dog/Public_News#fragment']) {
    assert.deepEqual(parseTargetReference(reference), { kind: 'username', value: 'public_news' });
  }
  for (const reference of ['https://t.me/+Ab_-9', 'https://t.me/joinchat/Ab_-9', 't.me/+Ab_-9', 't.me/joinchat/Ab_-9',
    'Ab_-9', '+Ab_-9', 'https://telegram.me/+Ab_-9/?utm_source=copy', 'http://telegram.dog/joinchat/Ab_-9',
    'tg:join?invite=Ab_-9', 'tg://join?invite=Ab_-9#fragment']) {
    assert.deepEqual(parseTargetReference(reference), { kind: 'invite_hash', value: 'Ab_-9' });
  }
  assert.deepEqual(parseTargetReference('abcdefghijklmnop'), { kind: 'invite_hash', value: 'abcdefghijklmnop' });
  assert.deepEqual(parseTargetReference('+abc'), { kind: 'invite_hash', value: 'abc' });
  assert.deepEqual(parseTargetReference('channel'), { kind: 'invite_hash', value: 'channel' });
  for (const input of ['tg://join?invite=12345', 't.me/joinchat/12345']) {
    const numeric = parseTargetReference(input);
    assert.deepEqual(numeric, { kind: 'invite_hash', value: '12345' });
    assert.equal(formatInviteLink(numeric.value), 'https://t.me/joinchat/12345');
    assert.deepEqual(parseTargetReference(formatInviteLink(numeric.value)), numeric);
  }
  assert.notDeepEqual(parseTargetReference('Ab_-9'), parseTargetReference('ab_-9'));
  for (const invalid of [null, '', 'invalid!', 'https://other.test/news', 'https://t.me/news/5',
    'https://t.me/+a%2Fb', 'https://t.me/@name', 'https://t.me/share/url?url=x', '@name#tag',
    'https://t.me//channel', 'https://t.me@other.test/name', 'https://t.me/+', '1234567890123456789', '-1001234567890',
    '+12345678900', 'https://t.me/+12345678900', 'tg://resolve?phone=12345678900', 'https://t.me/c/12345/1',
    'https://t.me/me?profile', 'https://t.me/iv?url=https://example.org', 't.me/contact/abcdef', 'https://t.me.evil.example/+Ab_-9',
    'https://telegram.me:8080/+Ab_-9', 'tg://join?invite=Ab_-9&invite=Other', 'tg://join?invite=a%2Fb',
    'tg://join?invite=', 't.me/joinchat/', 't.me/joinchat', 't.me/Login', '@SHARE', 't.me/c', '@' + 'x'.repeat(33), '+', 'bad code', '+!']) {
    assert.throws(() => parseTargetReference(invalid), { code: 'INVALID_ARGUMENT' });
  }
});

test('accepts Telegram references up to 256 UTF-16 code units including the link fragment', () => {
  for (const fragment of ['a'.repeat(246), 'я'.repeat(246), '界'.repeat(246), '😀'.repeat(123)]) {
    const reference = 't.me/news#' + fragment;
    assert.deepEqual(parseTargetReference(reference), { kind: 'username', value: 'news' });
    assert.throws(() => parseTargetReference(reference + 'a'), { code: 'INVALID_ARGUMENT' });
  }
});

test('rejects malformed IDs, cursor and pagination before reaching the database or Telegram', async () => {
  const service = createTargetService({});
  const valid = { accountName: 'reader', category: 'waiting' };
  for (const id of [1, '-1', '01', '9223372036854775808']) {
    await assert.rejects(service.list({ beforeId: id }), { code: 'INVALID_ARGUMENT' });
    await assert.rejects(service.listSession({ ...valid, beforeId: id }), { code: 'INVALID_ARGUMENT' });
    await assert.rejects(service.retry({ id }), { code: 'INVALID_ARGUMENT' });
    await assert.rejects(service.join({ id, accountName: 'reader' }), { code: 'INVALID_ARGUMENT' });
  }
  await assert.rejects(service.join({ id: '1', accountName: 'Reader/' }), { code: 'INVALID_ARGUMENT' });
  for (const limit of [-1, 1.2, 101, '5']) {
    await assert.rejects(service.list({ limit }), { code: 'INVALID_ARGUMENT' });
    await assert.rejects(service.listSession({ ...valid, limit }), { code: 'INVALID_ARGUMENT' });
  }
  for (const invalid of [{ accountName: '' }, { accountName: 'Reader/' }, { category: 'failed' }, { category: '' }]) {
    await assert.rejects(service.listSession({ ...valid, ...invalid }), { code: 'INVALID_ARGUMENT' });
  }
  await assert.rejects(service.listSession({}), { code: 'INVALID_ARGUMENT' });
});

test('queue filters are validated and bound outside the union before pagination', async () => {
  const calls = [];
  const service = createTargetService({ pool: {
    async query(sql, values) { calls.push({ sql, values }); return { rows: [] }; },
  } });
  for (const invalid of [{ status: 'removed' }, { status: 'other' }, { search: 'x'.repeat(257) }, { search: 4 }]) {
    await assert.rejects(service.list(invalid), { code: 'INVALID_ARGUMENT' });
  }
  const result = await service.list({ search: '  A_%  ', status: 'remove_failed', beforeId: '80', limit: 3 });
  assert.equal(result.filtersApplied, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].values, ['80', 4, 'remove_failed', 'A_%']);
  assert.match(calls[0].sql, /UNION ALL.*AS queue WHERE status = \$3 AND strpos.*ORDER BY id DESC LIMIT \$2/s);
});

const databaseUrl = process.env.TEST_DATABASE_URL;

test('target lists accept 100 rows and reject 101 before querying', async () => {
  const queries = [];
  const pool = { async query(sql, values) { queries.push(values); return { rows: [], rowCount: 0 }; } };
  const service = createTargetService({ pool });
  await service.list({ limit: 100 });
  await service.listSession({ accountName: 'reader', category: 'joined', limit: 100 });
  await assert.rejects(service.list({ limit: 101 }), { code: 'INVALID_ARGUMENT' });
  assert.deepEqual(queries, [[null, 101], [null, 101, 'reader']]);
});

test('PostgreSQL serializes explicit joins and recovers membership on the verified account', {
  skip: !databaseUrl && 'Set TEST_DATABASE_URL to run the target integration test',
}, async () => {
  const schema = 'spektr_targets_' + randomUUID().replaceAll('-', '');
  const admin = createPool(databaseUrl);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(databaseUrl);
  url.searchParams.set('options', `-c search_path=${schema}`);
  const pool = createPool(url.toString());
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let membership = 'not_joined';
  let userId = '501';
  let joins = 0;
  const monitor = {
    targetAccount(accountName) {
      if (accountName !== 'reader') throw Object.assign(new Error(), { code: 'FAILED_PRECONDITION' });
      return {
        userId,
        async inspect() { return { status: membership, chatId: '-1000000000051' }; },
        async join(ref) {
          assert.equal(ref.chatId, '-1000000000051');
          joins++;
          entered.resolve();
          await release.promise;
          return { status: 'awaiting_approval', chatId: ref.chatId };
        },
      };
    },
  };
  const service = createTargetService({ pool, monitor });
  try {
    await migrate(pool);
    const [same, item] = await Promise.all([service.add({ reference: '@Public_News' }),
      service.add({ reference: 'https://t.me/public_news' })]);
    assert.deepEqual(item, same);
    assert.deepEqual(item, { id: item.id, accountName: '', chatId: '', reference: '@public_news', status: 'pending' });
    const another = await service.add({ reference: 'https://t.me/joinchat/AbCd' });
    for (const reference of ['AbCd', '+AbCd', 'tg://join?invite=AbCd']) {
      assert.equal((await service.add({ reference })).id, another.id);
    }
    assert.equal(another.reference, 'https://t.me/+AbCd');
    const filtered = await service.list({ limit: 1, search: 'PUBLIC_NEWS', status: 'pending' });
    assert.deepEqual(filtered.targets, [item]);
    assert.equal(filtered.nextBeforeId, '');
    assert.deepEqual((await service.list({ search: 'public_news', status: 'failed' })).targets, []);
    assert.deepEqual(await service.list({ limit: 1 }), { targets: [another], nextBeforeId: another.id });
    assert.deepEqual(await service.list({ beforeId: another.id, limit: 1 }), { targets: [item], nextBeforeId: '' });

    const args = { id: item.id, accountName: 'reader' };
    const first = service.join(args);
    await Promise.race([entered.promise, first]);
    await assert.rejects(service.join(args), { code: 'ABORTED' });
    release.resolve();
    const waiting = await first;
    assert.equal(waiting.status, 'awaiting_approval');
    const stillWaiting = await service.join(args);
    assert.equal(stillWaiting.status, 'awaiting_approval');
    assert.ok(Date.parse(stillWaiting.nextCheckAt) >= Date.parse(waiting.nextCheckAt));
    membership = 'joined';
    const joined = await createTargetService({ pool, monitor }).join(args);
    assert.deepEqual(joined, { ...item, accountName: 'reader', chatId: '-1000000000051', status: 'joined' });
    assert.deepEqual(await service.join(args), joined);
    assert.equal(joins, 1);

    const covered = await service.join({ id: another.id, accountName: 'reader' });
    assert.deepEqual([covered.status, covered.accountName, covered.chatId], ['already_member', 'reader', joined.chatId]);
    assert.equal((await service.list()).targets[0].status, 'already_member');
    assert.equal(joins, 1);

    let settled = false;
    let uncertainJoins = 0;
    const restarted = () => createTargetService({ pool, monitor: {
      targetAccount() {
        return {
          userId,
          async inspect() { return { status: settled ? 'joined' : 'not_joined', chatId: '-1000000000052' }; },
          async join() {
            uncertainJoins++;
            throw Object.assign(new Error(), { code: 'UNAVAILABLE' });
          },
        };
      },
    } });
    const uncertain = await service.add({ reference: 't.me/confirmed_later' });
    const uncertainArgs = { id: uncertain.id, accountName: 'reader' };
    await assert.rejects(restarted().join(uncertainArgs), { code: 'UNAVAILABLE' });
    settled = true;
    assert.equal((await restarted().join(uncertainArgs)).status, 'joined');
    assert.equal(uncertainJoins, 1);

    userId = '502';
    await assert.rejects(service.join(args), { code: 'FAILED_PRECONDITION' });
    userId = '501';
    await pool.query("INSERT INTO telegram_cleanup_runs (account) VALUES ('reader')");
    await assert.rejects(service.join(args), { code: 'FAILED_PRECONDITION' });
    assert.equal(joins, 1);
  } finally {
    release.resolve();
    await pool.end();
    try {
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally {
      await admin.end();
    }
  }
});
