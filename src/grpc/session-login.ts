import type { LoginRequest } from '../modules/sessions/ports/accounts.ts';
import type { CreateSessionRequest__Output } from '../../.cache/grpc/spektr/v1/CreateSessionRequest.js';
import type { Handlers, ServiceHandlers } from './session-handlers.ts';
import type { Authorize } from './rpc.ts';
import { errorCode } from '../errors.js';
import { loginReasons, rpcMetadata } from '../contracts/transport.js';
import grpc from '@grpc/grpc-js';
import { telegramConfig } from '../config/telegram.js';
import { validFloodWaitSeconds } from '../telegram/flood-wait.js';
import { rpcError, validField } from './rpc.ts';

type LoginCall = Parameters<ServiceHandlers['createSession']>[0];
type ActiveLogins = Set<(code: string) => void>;

function startLogin(call: LoginCall, handlers: Pick<Handlers, 'create'>, activeLogins: ActiveLogins,
  challengeKinds: ReadonlySet<string>) {
  const controller = new AbortController();
  let started = false;
  let ended = false;
  let finished = false;
  let question: PromiseWithResolvers<string> | undefined;

  function finish() {
    finished = true;
    clearTimeout(deadline);
    activeLogins.delete(fail);
  }

  function fail(code: string | undefined, retryAfterSeconds?: unknown, reason?: unknown) {
    if (finished) return;
    finish();
    const error = Object.assign(new Error('Login interrupted.'), { code });
    controller.abort(error);
    question?.reject(error);
    question = undefined;
    if (!call.cancelled) {
      const reply = rpcError(code);
      if (code === 'RESOURCE_EXHAUSTED' && validFloodWaitSeconds(retryAfterSeconds) && retryAfterSeconds > 0) {
        reply.metadata = new grpc.Metadata();
        reply.metadata.set(rpcMetadata.retryAfter, String(retryAfterSeconds));
      } else if (typeof reason === 'string' && Object.hasOwn(loginReasons, reason) &&
          loginReasons[reason as keyof typeof loginReasons] === code) {
        reply.metadata = new grpc.Metadata();
        reply.metadata.set(rpcMetadata.login, reason);
      }
      call.emit('error', reply);
    }
  }

  async function ask(kind: Parameters<LoginRequest['ask']>[0]) {
    controller.signal.throwIfAborted();
    if (finished || question || !challengeKinds.has(kind)) {
      throw Object.assign(new Error('Invalid challenge.'), { code: 'INTERNAL' });
    }
    if (ended) throw Object.assign(new Error('Request stream ended.'), { code: 'INVALID_ARGUMENT' });
    const pending = Promise.withResolvers<string>();
    question = pending;
    call.write({ challenge: { kind } });
    return pending.promise;
  }

  async function run(start: Pick<LoginRequest, 'accountName' | 'phoneNumber'>) {
    try {
      const result = await handlers.create({
        accountName: start.accountName, phoneNumber: start.phoneNumber, ask, signal: controller.signal,
      });
      if (finished) return;
      if (question) return fail('INTERNAL');
      call.write({ connected: result });
      finish();
      call.end();
    } catch (error) {
      const details = error && typeof error === 'object' ? error : {};
      fail(errorCode(error), 'retryAfterSeconds' in details ? details.retryAfterSeconds : undefined,
        'loginReason' in details ? details.loginReason : undefined);
    }
  }

  const deadline = setTimeout(() => fail('DEADLINE_EXCEEDED'), telegramConfig.loginTimeoutMs);
  deadline.unref();
  activeLogins.add(fail);
  call.on('cancelled', () => fail('CANCELLED'));
  call.on('error', () => fail('CANCELLED'));
  call.on('end', () => {
    ended = true;
    if (!started || question) fail('INVALID_ARGUMENT');
  });
  call.on('data', (request: CreateSessionRequest__Output) => {
    if (finished) return;
    if (!started && request.payload === 'start' &&
        validField(request.start?.accountName, telegramConfig.maxAccountNameLength) &&
        validField(request.start.phoneNumber, telegramConfig.maxPhoneNumberBytes)) {
      started = true;
      void run({ accountName: request.start.accountName, phoneNumber: request.start.phoneNumber });
    } else if (request.payload === 'answer' && question && validField(request.answer?.value, telegramConfig.maxChallengeAnswerBytes)) {
      const pending = question;
      question = undefined;
      pending.resolve(request.answer.value);
    } else {
      fail('INVALID_ARGUMENT');
    }
  });
}

export function createLoginStreams(handlers: Pick<Handlers, 'create'>, authorize: Authorize,
  challengeKinds: ReadonlySet<string>) {
  const active: ActiveLogins = new Set();
  let stopping = false;
  return {
    async handle(call: LoginCall) {
      try {
        await authorize(call);
        if (call.cancelled) return;
        if (stopping) call.emit('error', rpcError('UNAVAILABLE'));
        else startLogin(call, handlers, active, challengeKinds);
      } catch (error) {
        if (!call.cancelled) call.emit('error', rpcError(errorCode(error)));
      }
    },
    stop() {
      stopping = true;
      for (const fail of active) fail('UNAVAILABLE');
    },
  };
}
