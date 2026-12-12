import assert from 'node:assert/strict';
import test from 'node:test';
import { Api, TelegramClient } from 'teleproto';
import { FloodWaitError, PhoneCodeInvalidError, PhoneNumberInvalidError } from 'teleproto/errors';
import { StringSession } from 'teleproto/sessions';
import { authorizeTelegram } from '../src/modules/sessions/infrastructure/telegram/authorize.js';

const options = { apiId: 12345, apiHash: 'a'.repeat(32), phoneNumber: '+15550100123' };

test('asks for Telegram challenges and returns the saved session after sign-in', async t => {
  const challenges = [];
  const answers = ['12345', ' test password ', 'test@example.org', '32100'];
  t.mock.method(TelegramClient.prototype, 'start', async function (params) {
    assert.equal(await params.phoneNumber(), options.phoneNumber);
    const received = [
      await params.phoneCode(true), await params.password('hint'),
      await params.emailAddress(), await params.emailVerification({ emailPattern: 'te***' }),
    ];
    assert.deepEqual(received, answers);
  });
  const destroy = t.mock.method(TelegramClient.prototype, 'destroy', async () => {});
  t.mock.method(StringSession.prototype, 'save', () => 'saved-test-session');
  const session = await authorizeTelegram({ ...options, ask(kind) {
    challenges.push(kind);
    return answers[challenges.length - 1];
  } });
  assert.deepEqual(challenges, ['PHONE_CODE', 'PASSWORD', 'EMAIL_ADDRESS', 'EMAIL_CODE']);
  assert.equal(session, 'saved-test-session');
  assert.equal(destroy.mock.callCount(), 1);
});

test('a Telegram signup response stops before registration without parsing SDK messages', async t => {
  const rpc = t.mock.method(TelegramClient.prototype, 'invoke', async request => {
    assert.ok(request instanceof Api.auth.SendCode);
    return new Api.auth.SentCodeSuccess({ authorization: new Api.auth.AuthorizationSignUpRequired({}) });
  });
  t.mock.method(TelegramClient.prototype, 'start', function (params) {
    return this.signInUser(options, params);
  });
  t.mock.method(TelegramClient.prototype, 'destroy', async () => {});
  await assert.rejects(authorizeTelegram({ ...options, ask: assert.fail }),
    { code: 'FAILED_PRECONDITION', loginReason: 'unregistered' });
  assert.equal(rpc.mock.callCount(), 1);
});

test('classifies Telegram errors and hides raw request and transport details', async t => {
  const cases = [
    [new PhoneNumberInvalidError({ request: { className: 'secret' } }), 'INVALID_ARGUMENT'],
    [{ errorMessage: 'PASSWORD_HASH_INVALID' }, 'UNAUTHENTICATED'],
    [{ errorMessage: 'PHONE_CODE_INVALID' }, 'UNAUTHENTICATED'],
    [{ errorMessage: 'CODE_INVALID' }, 'UNAUTHENTICATED'],
    [{ errorMessage: 'PHONE_CODE_EXPIRED' }, 'DEADLINE_EXCEEDED'],
    [{ errorMessage: 'EMAIL_VERIFY_EXPIRED' }, 'DEADLINE_EXCEEDED'],
    [{ errorMessage: 'PEER_FLOOD', code: 400 }, 'PERMISSION_DENIED'],
    [new FloodWaitError({ capture: '17', request: { className: 'secret' } }), 'RESOURCE_EXHAUSTED'],
    [{ errorMessage: 'PHONE_NUMBER_UNOCCUPIED' }, 'FAILED_PRECONDITION'],
    [new Error('No account is registered with this phone number: secret'), 'UNAVAILABLE'],
    [new Error('secret transport error'), 'UNAVAILABLE'],
  ];
  const destroy = t.mock.method(TelegramClient.prototype, 'destroy', async () => {});
  let failure;
  t.mock.method(TelegramClient.prototype, 'start', async params => {
    if (await params.onError(failure)) throw new Error('AUTH_USER_CANCEL');
    assert.fail('The library should stop after a rejected interaction');
  });
  for (const [error, code] of cases) {
    failure = error;
    await assert.rejects(authorizeTelegram({ ...options, ask: assert.fail }), reported => {
      assert.equal(reported.code, code);
      assert.doesNotMatch(reported.message, /secret|AUTH_USER_CANCEL/);
      return true;
    });
  }
  assert.equal(destroy.mock.callCount(), cases.length);
});

test('cancelling while a challenge is unanswered releases both caller and Telegram callback', async t => {
  const entered = Promise.withResolvers();
  const controller = new AbortController();
  let pendingChallenge;
  t.mock.method(TelegramClient.prototype, 'start', async params => {
    pendingChallenge = params.phoneCode();
    return pendingChallenge;
  });
  const destroy = t.mock.method(TelegramClient.prototype, 'destroy', async () => {});
  const login = authorizeTelegram({ ...options, signal: controller.signal, ask() {
    entered.resolve();
    return new Promise(() => {});
  } });
  await entered.promise;
  controller.abort();
  await assert.rejects(login, { code: 'CANCELLED' });
  await assert.rejects(pendingChallenge, { code: 'CANCELLED' });
  assert.equal(destroy.mock.callCount(), 1);
});

test('preserves the Telegram wait and reports the original error once', async t => {
  const error = new FloodWaitError({ capture: '73', request: { className: 'secret' } });
  t.mock.method(TelegramClient.prototype, 'start', async params => {
    await params.onError(error);
    throw new Error('AUTH_USER_CANCEL');
  });
  t.mock.method(TelegramClient.prototype, 'destroy', async () => {});
  const events = [];
  const deadline = '2026-12-11T01:12:30.000Z';
  const onWait = t.mock.fn(async () => deadline);
  await assert.rejects(authorizeTelegram({ ...options, accountName: 'work', recordError: event => events.push(event), onWait }),
    { code: 'RESOURCE_EXHAUSTED', retryAfterSeconds: 73 });
  assert.deepEqual(onWait.mock.calls.map(call => call.arguments), [[73]]);
  assert.equal(events.length, 1);
  assert.equal(events[0].retryAt, deadline);
  assert.equal(events[0].operation, 'login');
  assert.equal(events[0].accountName, 'work');
  assert.equal(events[0].error, error);
});

test('Teleproto stops after one invalid code and reports its original RPC failure', async t => {
  t.mock.method(TelegramClient.prototype, 'connect', async () => {});
  t.mock.method(TelegramClient.prototype, 'invoke', async request => {
    if (request instanceof Api.updates.GetState) throw new Error('No existing session');
    if (request instanceof Api.auth.SendCode) {
      return new Api.auth.SentCode({
        type: new Api.auth.SentCodeTypeApp({ length: 5 }), phoneCodeHash: 'test-hash',
      });
    }
    if (request instanceof Api.auth.SignIn) throw new PhoneCodeInvalidError({ request });
    assert.fail('Unexpected Telegram request');
  });
  const ask = t.mock.fn(() => '12345');
  await assert.rejects(authorizeTelegram({ ...options, ask }), { code: 'UNAUTHENTICATED' });
  assert.deepEqual(ask.mock.calls.map(call => call.arguments), [['PHONE_CODE']]);
});

test('a deadline destroys a connecting client and returns even if the transport stalls', async t => {
  const entered = Promise.withResolvers();
  const controller = new AbortController();
  t.mock.method(TelegramClient.prototype, 'start', () => {
    entered.resolve();
    return new Promise(() => {});
  });
  const destroy = t.mock.method(TelegramClient.prototype, 'destroy', () => new Promise(() => {}));
  const login = authorizeTelegram({ ...options, signal: controller.signal, ask: assert.fail });
  await entered.promise;
  controller.abort(new DOMException('secret detail', 'TimeoutError'));
  await assert.rejects(login, { code: 'DEADLINE_EXCEEDED' });
  assert.equal(destroy.mock.callCount(), 1);
});
