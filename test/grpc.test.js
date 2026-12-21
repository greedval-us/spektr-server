import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import grpc from '@grpc/grpc-js';
import loader from '@grpc/proto-loader';
import { createRuleCatalog } from '../src/modules/rules/infrastructure/postgres/rule-catalog.js';
import { rpcMetadata } from '../src/contracts/transport.js';
import { sessionHandlers } from '../src/grpc/session-handlers.ts';
import { writeFrame } from '../src/grpc/stream.js';
import { startGrpcServer } from '../src/grpc/server.js';

const protoFile = fileURLToPath(new URL('../proto/spektr/v1/telegram_sessions.proto', import.meta.url));
const { TelegramSessions } = grpc.loadPackageDefinition(loader.loadSync(protoFile, { enums: String })).spektr.v1;
const metadata = new grpc.Metadata();
metadata.set('authorization', 'Bearer test-token');
const start = { start: { accountName: 'work', phoneNumber: '+15555550123' } };
const connected = { accountName: 'work', userId: '9007199254740993' };

test('login wait metadata transports the Telegram delay without raw details', async t => {
  const client = await serve(t, { create() {
    throw Object.assign(new Error('private'), { code: 'RESOURCE_EXHAUSTED', retryAfterSeconds: 432 });
  } });
  const stream = client.createSession(metadata, options());
  const reply = once(stream, 'error');
  stream.write(start);
  const [error] = await reply;
  assert.equal(error.code, grpc.status.RESOURCE_EXHAUSTED);
  assert.deepEqual(error.metadata.get('spektr-retry-after-seconds'), ['432']);
  assert.doesNotMatch(error.details, /private/);
});

test('only allowlisted Telegram failures have a public reason, device denial does not', async t => {
  const client = await serve(t, { create() {
    throw Object.assign(new Error('private'), { code: 'UNAUTHENTICATED', loginReason: 'invalid_answer' });
  } });
  for (const [headers, reasons] of [[metadata, ['invalid_answer']], [new grpc.Metadata(), []]]) {
    const stream = client.createSession(headers, options());
    const reply = once(stream, 'error');
    stream.write(start);
    const [error] = await reply;
    assert.equal(error.code, grpc.status.UNAUTHENTICATED);
    assert.deepEqual(error.metadata.get('spektr-login-reason'), reasons);
    assert.doesNotMatch(error.details, /private/);
  }
});

async function serve(t, handlers, clientAccess) {
  const server = await startGrpcServer({ host: '127.0.0.1', port: 0, token: 'test-token', handlers, clientAccess });
  const client = new TelegramSessions('127.0.0.1:' + server.port, grpc.credentials.createInsecure());
  t.after(async () => {
    client.close();
    await server.stop();
  });
  return client;
}

function options() {
  return { deadline: Date.now() + 4000 };
}

test('capture management authenticates every method and preserves explicit reset and pause fields', async t => {
  const calls = [];
  const client = await serve(t, { capture: {
    list: () => ({ scenarios: [{ id: '7', name: 'Высокий', minPriority: 4, collectionId: '11', usageCount: 2, version: '4' }] }),
    get: input => ({ memberships: input.chatIds.map(chatId => ({ chatId, paused: true })) }),
    save: input => { calls.push(input.minPriority); return { ...input, id: '7' }; },
    assign: input => { calls.push([input.userId, input.chatIds, input.paused, input.scenarioId]); return {}; },
    remove: input => { calls.push(input.id); return {}; },
  } });
  const rpc = (method, data, auth = metadata) => new Promise((resolve, reject) =>
    client[method](data, auth, options(), (error, reply) => error ? reject(error) : resolve(reply)));
  for (const method of ['listCaptureScenarios', 'saveCaptureScenario', 'deleteCaptureScenario', 'getChatCapture', 'setChatCapture']) {
    await assert.rejects(rpc(method, {}, new grpc.Metadata()), { code: grpc.status.UNAUTHENTICATED });
  }
  assert.equal((await rpc('listCaptureScenarios', {})).scenarios[0].usageCount, 2);
  assert.equal((await rpc('listCaptureScenarios', {})).scenarios[0].version, '4');
  await rpc('saveCaptureScenario', { name: 'Новый', collectionId: '11', minPriority: 0 });
  const identity = { userId: '9007199254740993', accountName: 'reader', chatIds: ['-12'] };
  assert.equal((await rpc('getChatCapture', identity)).memberships[0].paused, true);
  await rpc('setChatCapture', { ...identity, paused: false, scenarioId: '' });
  await rpc('setChatCapture', { ...identity, paused: true });
  await rpc('deleteCaptureScenario', { id: '7' });
  assert.deepEqual(calls, [0, [identity.userId, ['-12'], false, ''], [identity.userId, ['-12'], true, undefined], '7']);
});

function connect(client, headers = metadata) {
  return new Promise((resolve, reject) => {
    client.connectSession({ accountName: 'work' }, headers, options(), (error, response) => {
      if (error) reject(error);
      else resolve(response);
    });
  });
}

test('session error journal requires authorization and returns only the requested page', async t => {
  const request = { accountName: 'work', beforeId: '9007199254741001', limit: 25 };
  const page = { entries: [{ id: '9007199254740998', occurredAt: '2026-12-10T09:00:00.000Z',
    operation: 'rpc', method: 'channels.JoinChannel', reason: 'FLOOD_WAIT', rpcCode: 420,
    retryAt: '2026-12-10T09:01:00.000Z' }], nextBeforeId: '9007199254740998' };
  const listSessionErrors = t.mock.fn(async input => { assert.deepEqual(input, request); return page; });
  const client = await serve(t, { listSessionErrors });
  const load = headers => new Promise((resolve, reject) => {
    client.listSessionErrors(request, headers, options(), (error, result) => error ? reject(error) : resolve(result));
  });
  await assert.rejects(load(new grpc.Metadata()), { code: grpc.status.UNAUTHENTICATED });
  assert.equal(listSessionErrors.mock.callCount(), 0);
  assert.deepEqual(await load(metadata), page);
});

test('match feed authorizes before reading and transports every reason and both discussion links', async t => {
  const query = { search: 'мост', collection: 'Город', kind: 'comment', minPriority: '0',
    beforeId: '9007199254740995', limit: 25 };
  const postUrl = 'https://t.me/c/125/67';
  const reply = { nextBeforeId: '9007199254740993', collections: ['Город', 'Авторы'], items: [{
    id: '9007199254740993', text: 'Когда откроют мост?', sentAt: '2026-12-08T10:00:00.000Z', kind: 'comment',
    account: 'reader', chatTitle: 'Обсуждение', sender: 'Ольга', postUrl, commentUrl: postUrl + '?comment=321', priority: 8,
    reasons: [{ kind: 'phrase', value: 'мост', matchedText: 'мост', collection: 'Город', priority: 1 },
      { kind: 'sender', value: '9007199254740994', collection: 'Авторы', priority: 8, comment: 'Редактор' }],
  }] };
  const list = t.mock.fn(async args => { assert.deepEqual(args, query); return reply; });
  const client = await serve(t, { matchFeed: { list } });
  const request = headers => new Promise((resolve, reject) => {
    client.listMatches(query, headers, options(), (error, value) => error ? reject(error) : resolve(value));
  });
  await assert.rejects(request(new grpc.Metadata()), { code: grpc.status.UNAUTHENTICATED });
  assert.equal(list.mock.callCount(), 0);
  assert.deepEqual(await request(metadata), reply);
  assert.equal(list.mock.callCount(), 1);
});

test('pages by encoded size, preserving the cursor and streaming exceptional rows without losing reasons', async t => {
  const reasons = Array.from({ length: 600 }, (_, i) => ({ value: String(i), comment: 'Я'.repeat(3584) }));
  const items = ['3', '2', '1'].map(id => ({ id, reasons: id === '1' ? reasons : reasons.slice(0, 300) }));
  const list = t.mock.fn(({ beforeId = '4', limit = 3 }, viewer) => {
    assert.equal(viewer, 'server-admin');
    const rows = items.filter(item => item.id < beforeId);
    return { items: rows.slice(0, limit), collections: ['Архив'], nextBeforeId: rows.length > limit ? rows[limit - 1].id : '' };
  });
  const client = await serve(t, { matchFeed: { list } });
  const read = beforeId => new Promise((resolve, reject) => client.listMatches({ beforeId }, metadata, options(),
    (error, page) => error ? reject(error) : resolve(page)));
  const denied = client.streamMatch({}, new grpc.Metadata(), options());
  const [error] = await once(denied, 'error');
  assert.equal(error.code, grpc.status.UNAUTHENTICATED);
  assert.equal(list.mock.callCount(), 0);
  const first = await read('4');
  assert.equal(first.nextBeforeId, '3');
  assert.equal(first.items.length, 1);
  const second = await read(first.nextBeforeId);
  assert.equal(second.nextBeforeId, '2');
  await assert.rejects(read(second.nextBeforeId), { code: grpc.status.OUT_OF_RANGE });
  const frames = await Array.fromAsync(client.streamMatch({ beforeId: '2' }, metadata, options()));
  assert.deepEqual(frames.flatMap(frame => frame.collections ?? []), ['Архив']);
  assert.deepEqual(frames.flatMap(frame => frame.items?.[0].reasons ?? []), reasons);
  assert.equal(frames.at(-1).nextBeforeId, '');
});

test('unread count, visible IDs and feed use the same authenticated viewer for each client', async t => {
  const first = 'device-a', second = 'device-b';
  const calls = [];
  const item = '9007199254740993';
  const counted = { count: '9007199254741001' };
  const read = (viewer, ids = null) => { calls.push({ viewer, ids }); return counted; };
  const client = await serve(t, {
    matchViews: { count: read, mark: (viewer, { ids }) => read(viewer, ids), unmark: (viewer, { ids }) => read(viewer, ids) },
    conversation: { resolveLink(request) {
      assert.deepEqual(request, { id: item, kind: 'comment' });
      return { url: 'https://t.me/c/123/7?comment=9' };
    } },
    matchFeed: {
      list: (_request, viewer) => { read(viewer); return { items: [{ id: item, viewed: true }] }; },
      countUnread: (request, viewer) => {
        assert.equal(request.kind, 'comment');
        assert.equal(request.review.favorites, true);
        return read(viewer);
      },
      markFiltered: (request, viewer) => {
        assert.equal(request.unreadOnly, true);
        assert.equal(request.kind, 'comment');
        assert.equal(request.review.favorites, true);
        read(viewer);
        return {};
      },
    },
  }, { accepts: async value => [first, second].includes(value) });
  const invoke = (method, credential, value = {}) => {
    const headers = new grpc.Metadata();
    if (credential) headers.set('authorization', 'Bearer ' + credential);
    return new Promise((resolve, reject) => client[method](value, headers, options(),
      (error, response) => error ? reject(error) : resolve(response)));
  };
  for (const method of ['resolveMatchLink', 'markMatchesViewed', 'markMatchesUnread', 'getMatchUnreadCount',
    'getFilteredMatchUnreadCount', 'markFilteredMatchesViewed']) {
    await assert.rejects(invoke(method), { code: grpc.status.UNAUTHENTICATED });
    await assert.rejects(invoke(method, 'unknown'), { code: grpc.status.UNAUTHENTICATED });
  }
  assert.equal(calls.length, 0);
  assert.deepEqual(await invoke('getMatchUnreadCount', first), counted);
  await invoke('markMatchesViewed', first, { ids: [item] });
  assert.deepEqual(await invoke('listMatches', first), { items: [{ id: item, viewed: true }] });
  await invoke('getMatchUnreadCount', second);
  await invoke('markMatchesViewed', 'test-token');
  assert.match(calls[0].viewer, /^[a-f0-9]{64}$/);
  assert.equal(calls[1].viewer, calls[0].viewer);
  assert.equal(calls[2].viewer, calls[0].viewer);
  assert.notEqual(calls[3].viewer, calls[0].viewer);
  assert.deepEqual(calls[1].ids, [item]);
  assert.deepEqual(calls[4], { viewer: 'server-admin', ids: [] });
  const query = { kind: 'comment', review: { favorites: true } };
  assert.deepEqual(await invoke('getFilteredMatchUnreadCount', second, query), counted);
  assert.equal(calls[5].viewer, calls[3].viewer);
  await invoke('markFilteredMatchesViewed', second, { ...query, unreadOnly: true });
  assert.equal(calls[6].viewer, calls[3].viewer);
  assert.deepEqual(await invoke('markMatchesUnread', second, { ids: [item] }), counted);
  assert.deepEqual(calls[7], { viewer: calls[3].viewer, ids: [item] });
  assert.deepEqual(await invoke('resolveMatchLink', first, { id: item, kind: 'comment' }),
    { url: 'https://t.me/c/123/7?comment=9' });
});

test('catalog RPCs require access and preserve rule IDs and collection membership', async t => {
  const senderId = '9007199254740997';
  const edit = { id: senderId, version: '9007199254740999', kind: 'sender', value: senderId, priority: 12, collectionId: '8', comment: 'Контакт' };
  const ruleCatalog = {};
  const page = { rules: [{ ...edit, enabled: true }], total: 1, collections: [{ id: '8', name: 'Город', version: '7' }] };
  const calls = [
    ['listRules', { offset: 0, limit: 10, collectionId: '8' }, page],
    ['saveRule', edit, {}],
    ['deleteRule', { kind: 'sender', id: senderId, version: edit.version }, {}],
    ['saveCollection', page.collections[0], {}],
    ['deleteCollection', { id: '8', version: '7' }, {}],
  ];
  for (const [name, expected, reply] of calls) {
    ruleCatalog[name] = t.mock.fn(async input => {
      assert.deepEqual(input, expected);
      return reply;
    });
  }
  const client = await serve(t, { ruleCatalog });
  for (const [name, request, reply] of calls) {
    const invoke = headers => new Promise((resolve, reject) => client[name](request, headers, options(),
      (error, result) => error ? reject(error) : resolve(result)));
    await assert.rejects(invoke(new grpc.Metadata()), { code: grpc.status.UNAUTHENTICATED });
    assert.deepEqual(await invoke(metadata), reply);
    assert.equal(ruleCatalog[name].mock.callCount(), 1);
  }
});

test('SaveRule accepts exactly 8192 encoded bytes and rejects the next byte before storage', async t => {
  const query = t.mock.fn(async () => ({ rowCount: 1 }));
  const client = await serve(t, { ruleCatalog: createRuleCatalog({ query }) });
  const save = comment => new Promise((resolve, reject) => client.saveRule(
    { id: '', kind: 'phrase', value: 'x', priority: 0, collectionId: '', comment }, metadata, options(),
    (error, reply) => error ? reject(error) : resolve(reply)));
  const boundary = 'ю'.repeat(4086);
  await save(boundary);
  await assert.rejects(save(boundary + 'x'), { code: grpc.status.RESOURCE_EXHAUSTED });
  assert.equal(query.mock.callCount(), 1);
});

test('ReplaceRule authenticates and requires unambiguous edit metadata before writing', async t => {
  const query = t.mock.fn(async () => ({ rowCount: 1 }));
  const client = await serve(t, { ruleCatalog: createRuleCatalog({ query }) });
  const body = { id: '', kind: 'phrase', value: 'x', priority: 0, collectionId: '', comment: 'ю'.repeat(4086) };
  const id = '9007199254740993';
  const version = '9223372036854775807';
  const headers = metadata.clone();
  headers.set(rpcMetadata.ruleId, id);
  headers.set(rpcMetadata.ruleVersion, version);
  const invoke = (data, auth = headers) => new Promise((resolve, reject) => client.replaceRule(data, auth, options(),
    (error, reply) => error ? reject(error) : resolve(reply)));
  await assert.rejects(invoke(body, new grpc.Metadata()), { code: grpc.status.UNAUTHENTICATED });
  await assert.rejects(invoke(body, metadata), { code: grpc.status.INVALID_ARGUMENT });
  await assert.rejects(invoke({ ...body, id, comment: '' }), { code: grpc.status.INVALID_ARGUMENT });
  await assert.rejects(invoke({ ...body, version, comment: '' }), { code: grpc.status.INVALID_ARGUMENT });
  const repeated = headers.clone();
  repeated.add(rpcMetadata.ruleId, '1');
  await assert.rejects(invoke(body, repeated), { code: grpc.status.INVALID_ARGUMENT });
  await assert.rejects(invoke({ ...body, comment: body.comment + 'x' }), { code: grpc.status.RESOURCE_EXHAUSTED });
  assert.equal(query.mock.callCount(), 0);
  await invoke(body);
  assert.equal(query.mock.callCount(), 1);
  const [sql, params] = query.mock.calls[0].arguments;
  assert.match(sql, /UPDATE monitored_phrases/);
  assert.deepEqual(params.slice(0, 2), [id, version]);
});

test('rule import authenticates, bounds each batch and reports committed rows in input order', async t => {
  const inserted = new Set();
  const query = t.mock.fn(async (_sql, [payload]) => {
    const batch = JSON.parse(payload);
    if (batch.some(rule => rule.value === '13')) throw new Error('private storage detail');
    const previous = inserted.size;
    for (const { value } of batch) inserted.add(value);
    return { rows: [{ added: inserted.size - previous }] };
  });
  const client = await serve(t, { ruleCatalog: createRuleCatalog({ query }) });
  const send = (rules, headers = metadata) => new Promise((resolve, reject) => client.importRules(
    { rules }, headers, options(), (error, reply) => error ? reject(error) : resolve(reply)));
  const sender = value => ({ kind: 'sender', value });
  const first = sender('9007199254740997');
  await assert.rejects(send([first], new grpc.Metadata()), { code: grpc.status.UNAUTHENTICATED });
  await assert.rejects(send(Array(101).fill(first)), { code: grpc.status.INVALID_ARGUMENT });
  await assert.rejects(send([{ ...first, comment: 'a'.repeat(8192) }]), { code: grpc.status.RESOURCE_EXHAUSTED });
  assert.equal(query.mock.callCount(), 0);
  assert.deepEqual(await send([first, first, { ...first, id: '42' }, sender('7')]),
    { added: 1, duplicates: 1, failedRow: 3, errorCode: 'INVALID_ARGUMENT' });
  assert.deepEqual([...inserted], [first.value]);
  assert.deepEqual(await send(Array(100).fill(first)), { added: 0, duplicates: 100, failedRow: 0, errorCode: '' });
  await assert.rejects(send([sender('8'), sender('13'), sender('7')]), error => {
    assert.equal(error.code, grpc.status.INTERNAL);
    assert.doesNotMatch(error.details, /private/);
    return true;
  });
  assert.deepEqual([...inserted], [first.value]);
  assert.equal(query.mock.callCount(), 3, 'do not replay a batch after an unknown storage failure');
});

test('deletion authenticates the client and returns the transfer summary', async t => {
  const counts = { accountName: 'work', queuedCount: 3, coveredCount: 2, needsInviteCount: 1 };
  const selection = { accountName: 'work', expectedRevision: 'x'.repeat(43) };
  const remove = t.mock.fn(async request => {
    assert.deepEqual(request, selection);
    return counts;
  });
  const client = await serve(t, { remove });
  const request = (headers, method = 'deleteSessionChecked') => new Promise((resolve, reject) => {
    client[method](selection, headers, options(), (error, result) => error ? reject(error) : resolve(result));
  });
  await assert.rejects(request(new grpc.Metadata()), { code: grpc.status.UNAUTHENTICATED });
  await assert.rejects(request(metadata, 'deleteSession'), { code: grpc.status.FAILED_PRECONDITION });
  assert.deepEqual(await request(metadata), counts);
  assert.equal(remove.mock.callCount(), 1);
});

test('group deletion and retry authenticate and route the exact selection', async t => {
  const id = '9007199254740995';
  const membership = { accountName: 'offline', chatId: '-9007199254740997' };
  const remove = t.mock.fn(async () => ({ id, status: 'removing' }));
  const retry = t.mock.fn(async () => ({ id, status: 'pending' }));
  const client = await serve(t, { targets: { remove, retry } });
  const rpc = (name, args, headers = metadata) => new Promise((resolve, reject) =>
    client[name](args, headers, options(), (error, result) => error ? reject(error) : resolve(result)));
  for (const method of ['deleteTarget', 'leaveMembershipChecked', 'retryTarget']) {
    await assert.rejects(rpc(method, { id }, new grpc.Metadata()), { code: grpc.status.UNAUTHENTICATED });
  }
  await assert.rejects(rpc('deleteTarget', {}), { code: grpc.status.INVALID_ARGUMENT });
  assert.equal((await rpc('deleteTarget', { id, expectedAccountName: '' })).status, 'removing');
  await assert.rejects(rpc('deleteTarget', { membership }), { code: grpc.status.FAILED_PRECONDITION });
  const checked = { ...membership, expectedUserId: connected.userId };
  await assert.rejects(rpc('leaveMembershipChecked', membership), { code: grpc.status.INVALID_ARGUMENT });
  assert.equal((await rpc('leaveMembershipChecked', checked)).status, 'removing');
  assert.equal((await rpc('retryTarget', { id })).status, 'pending');
  assert.deepEqual(remove.mock.calls.map(call => call.arguments), [[{ id, expectedAccountName: '' }], [checked]]);
  assert.deepEqual(retry.mock.calls.map(call => call.arguments), [[{ id }]]);
});

test('participation forwards only recognized precondition reasons on the participation RPC', async t => {
  let code = 'FAILED_PRECONDITION';
  let participationReason = 'cleanup_running';
  const deny = () => { throw Object.assign(new Error('private detail'), { code, participationReason }); };
  const client = await serve(t, { setParticipation: deny, connect: deny });
  const request = () => new Promise((resolve, reject) => client.setParticipationChecked(
    { accountName: 'work', expectedUserId: connected.userId, enabled: true }, metadata, options(),
    (error, reply) => error ? reject(error) : resolve(reply)));
  const check = (result, expected) => assert.rejects(result, error => {
    assert.equal(error.code, grpc.status[code]);
    assert.deepEqual(error.metadata.get('spektr-participation-reason'), expected);
    assert.doesNotMatch(error.details, /private/);
    return true;
  });
  await check(request(), ['cleanup_running']);
  await check(connect(client), []);
  participationReason = 'private detail';
  await check(request(), []);
  code = 'INTERNAL';
  participationReason = 'session_busy';
  await check(request(), []);
});

test('unary connect requires one valid bearer token and returns the string user ID', async t => {
  let requests = 0;
  const client = await serve(t, {
    async connect(request) {
      requests++;
      assert.deepEqual(request, { accountName: 'work' });
      return connected;
    },
  });
  const combined = new grpc.Metadata();
  combined.set('authorization', 'Bearer test-token, Bearer test-token');
  const wrong = new grpc.Metadata();
  wrong.set('authorization', 'Bearer incorrect');
  for (const headers of [new grpc.Metadata(), wrong, combined]) {
    await assert.rejects(connect(client, headers), { code: grpc.status.UNAUTHENTICATED });
  }
  assert.deepEqual(await connect(client), connected);
  assert.equal(requests, 1);
});

test('stream completes a challenge exchange after the client half-closes with its last answer', async t => {
  const answers = ['12345', ' a password ', 'mail@example.org', '54321'];
  const kinds = ['PHONE_CODE', 'PASSWORD', 'EMAIL_ADDRESS', 'EMAIL_CODE'];
  const client = await serve(t, {
    async create({ accountName, phoneNumber, ask, signal }) {
      assert.equal(accountName, 'work');
      assert.equal(phoneNumber, '+15555550123');
      assert.equal(signal.aborted, false);
      for (const [index, kind] of kinds.entries()) assert.equal(await ask(kind), answers[index]);
      return connected;
    },
  });
  const call = client.createSession(metadata, options());
  call.write(start);
  let index = 0;
  let result;
  for await (const event of call) {
    if (event.challenge) {
      assert.equal(event.challenge.kind, kinds[index]);
      call.write({ answer: { value: answers[index++] } });
      if (index === kinds.length) call.end();
    } else {
      result = event.connected;
    }
  }
  assert.equal(index, kinds.length);
  assert.deepEqual(result, connected);
});

test('stream rejects unauthorized, out-of-order and incomplete exchanges', async t => {
  const client = await serve(t, {
    async create({ ask }) {
      await ask('PHONE_CODE');
      return connected;
    },
  });
  for (const [headers, requests, code] of [
    [new grpc.Metadata(), [start], grpc.status.UNAUTHENTICATED],
    [metadata, [], grpc.status.INVALID_ARGUMENT],
    [metadata, [{ answer: { value: '12345' } }], grpc.status.INVALID_ARGUMENT],
    [metadata, [start, start], grpc.status.INVALID_ARGUMENT],
    [metadata, [start], grpc.status.INVALID_ARGUMENT],
  ]) {
    const call = client.createSession(headers, options());
    const failed = once(call, 'error');
    for (const request of requests) call.write(request);
    call.end();
    assert.equal((await failed)[0].code, code);
  }
});

test('client cancellation aborts the login and rejects its pending question', { timeout: 6000 }, async t => {
  const clean = Promise.withResolvers();
  const client = await serve(t, {
    async create({ ask, signal }) {
      try {
        await ask('PASSWORD');
      } finally {
        clean.resolve(signal.aborted);
      }
    },
  });
  const call = client.createSession(metadata, options());
  const failed = once(call, 'error');
  call.write(start);
  await once(call, 'data');
  call.cancel();
  assert.equal((await failed)[0].code, grpc.status.CANCELLED);
  assert.equal(await clean.promise, true);
});

test('application error codes are mapped without echoing sensitive details', async t => {
  const client = await serve(t, {
    connect() { throw Object.assign(new Error('secret from the service'), { code: 'NOT_FOUND' }); },
    create() { throw new Error('secret from the service'); },
  });
  const safe = code => error => error.code === code && !error.details.includes('secret');
  await assert.rejects(connect(client), safe(grpc.status.NOT_FOUND));
  const call = client.createSession(metadata, options());
  const failed = once(call, 'error');
  call.end(start);
  assert.ok(safe(grpc.status.INTERNAL)((await failed)[0]));
});

test('shutdown closes a login waiting for device authorization', { timeout: 6000 }, async t => {
  const checking = Promise.withResolvers();
  const approval = Promise.withResolvers();
  let logins = 0;
  const server = await startGrpcServer({
    host: '127.0.0.1', port: 0, token: 'server-token',
    handlers: { create() { logins++; return connected; } },
    clientAccess: {
      accepts() {
        checking.resolve();
        return approval.promise;
      },
    },
  });
  const client = new TelegramSessions('127.0.0.1:' + server.port, grpc.credentials.createInsecure());
  t.after(async () => {
    approval.resolve(false);
    client.close();
    await server.stop();
  });
  const call = client.createSession(metadata, options());
  const failed = once(call, 'error');
  call.write(start);
  await checking.promise;
  const shutdown = server.stop();
  approval.resolve(true);
  assert.equal((await failed)[0].code, grpc.status.UNAVAILABLE);
  await shutdown;
  assert.equal(logins, 0);
});

test('queue management authenticates clients and forwards the membership refresh flag', async t => {
  const target = { id: '17', reference: '@fixture', accountName: '', status: 'pending', chatId: '' };
  const session = { accountName: 'reader', userId: '99', connected: true, acceptsJoins: true };
  const calls = [];
  const page = { accountName: 'reader', category: 'joined', beforeId: '66', limit: 25 };
  const client = await serve(t, {
    listSessions() { return { sessions: [session] }; },
    cleanup: { preview({ accountName, expectedUserId }) {
      assert.equal(expectedUserId, session.userId);
      return { accountName, userId: expectedUserId, previewId: 'preview' };
    } },
    listSessionMemberships({ accountName }) {
      assert.equal(accountName, 'reader');
      return { memberships: [{ chatId: '-72', title: 'Group before Spektr', kind: 'group' }], syncState: 'ready' };
    },
    getSessionMembership(request) {
      assert.deepEqual(request, { accountName: 'reader', chatId: '-72' });
      return { membership: { chatId: '-72', title: 'Previous group', kind: 'group' },
        participantCount: 0, description: '', forum: false, source: 'cached' };
    },
    setParticipation(request) {
      calls.push(['participation', request.accountName, request.enabled, request.expectedUserId]);
      return { ...session, acceptsJoins: request.enabled };
    },
    targets: {
      add(request) { calls.push(['add', request.reference, request.refreshMemberships]); return target; },
      list() { return { targets: [target] }; },
      listSession(request) { calls.push(['listSession', request]); return { targets: [], nextBeforeId: '' }; },
    },
  });
  function rpc(method, request, headers = metadata) {
    return new Promise((resolve, reject) => client[method](request, headers, options(),
      (error, reply) => error ? reject(error) : resolve(reply)));
  }
  for (const [method, request] of [
    ['listSessions', {}], ['setParticipation', { accountName: 'reader', enabled: false }],
    ['setParticipationChecked', { accountName: 'reader', enabled: false, expectedUserId: session.userId }],
    ['addTarget', { reference: '@fixture' }], ['listTargets', {}],
    ['listSessionTargets', page],
    ['listSessionMemberships', { accountName: 'reader' }],
    ['getSessionMembership', { accountName: 'reader', chatId: '-72' }],
  ]) {
    await assert.rejects(rpc(method, request, new grpc.Metadata()), { code: grpc.status.UNAUTHENTICATED });
  }
  assert.deepEqual(await rpc('listSessions', {}), { sessions: [session] });
  const snapshot = await rpc('listSessions', { knownVersion: '' });
  assert.deepEqual(snapshot.sessions, [session]);
  assert.ok(snapshot.version);
  const unchanged = await rpc('listSessions', { knownVersion: snapshot.version });
  assert.equal(unchanged.version, snapshot.version);
  assert.deepEqual(unchanged.sessions ?? [], []);
  session.joinedCount = 0;
  const changed = await rpc('listSessions', { knownVersion: snapshot.version });
  assert.notEqual(changed.version, snapshot.version);
  assert.equal(changed.sessions[0].joinedCount, 0);
  delete session.joinedCount;
  await assert.rejects(rpc('previewSessionCleanup', { accountName: 'reader' }), { code: grpc.status.FAILED_PRECONDITION });
  const plan = await rpc('previewSessionCleanupChecked', { accountName: 'reader', expectedUserId: session.userId });
  assert.equal(plan.userId, session.userId);
  assert.deepEqual(await rpc('addTarget', { reference: target.reference, refreshMemberships: true }), target);
  assert.deepEqual((await rpc('listTargets', {})).targets, [target]);
  assert.equal((await rpc('listSessionTargets', page)).nextBeforeId, '');
  assert.equal((await rpc('listSessionMemberships', { accountName: 'reader' })).memberships[0].title, 'Group before Spektr');
  const details = await rpc('getSessionMembership', { accountName: 'reader', chatId: '-72' });
  assert.equal(details.participantCount, 0);
  assert.equal(details.forum, false);
  assert.equal(details.description, '');
  assert.equal(details.role, undefined);
  const change = { accountName: 'reader', enabled: false, expectedUserId: session.userId };
  await assert.rejects(rpc('setParticipation', change), { code: grpc.status.FAILED_PRECONDITION });
  await assert.rejects(rpc('setParticipationChecked', { accountName: 'reader', enabled: false }), { code: grpc.status.INVALID_ARGUMENT });
  await assert.rejects(rpc('setParticipationChecked', { ...change, enabled: undefined }), { code: grpc.status.INVALID_ARGUMENT });
  assert.equal((await rpc('setParticipationChecked', change)).acceptsJoins, false);
  assert.deepEqual(calls, [['add', '@fixture', true], ['listSession', page], ['participation', 'reader', false, session.userId]]);
});

test('an RPC cancelled during authorization cannot start a deletion', async () => {
  const permission = Promise.withResolvers();
  const reply = Promise.withResolvers();
  let deletions = 0;
  const service = sessionHandlers({ remove: () => { deletions++; } }, () => permission.promise, {}, TelegramSessions.service);
  const call = { request: { accountName: 'work', expectedRevision: 'v1' }, cancelled: false };
  service.deleteSessionChecked(call, reply.resolve);
  call.cancelled = true;
  permission.resolve('viewer');
  assert.equal((await reply.promise).code, grpc.status.CANCELLED);
  assert.equal(deletions, 0);
});

test('a stalled gRPC write releases its producer and detaches cancellation listeners', async () => {
  const call = Object.assign(new EventEmitter(), { write() {} });
  await assert.rejects(writeFrame(call, {}, 5), { code: 'DEADLINE_EXCEEDED' });
  assert.equal(call.listenerCount('cancelled'), 0);
  const frame = writeFrame(call, {});
  call.emit('cancelled');
  await assert.rejects(frame, { code: 'CANCELLED' });
  assert.equal(call.listenerCount('cancelled'), 0);
});
