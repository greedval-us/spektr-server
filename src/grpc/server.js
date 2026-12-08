import { createHash, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import grpc from '@grpc/grpc-js';
import loader from '@grpc/proto-loader';

const protoFile = fileURLToPath(new URL('../../proto/spektr/v1/telegram_sessions.proto', import.meta.url));
const { TelegramSessions } = grpc.loadPackageDefinition(loader.loadSync(protoFile, { oneofs: true })).spektr.v1;
const challengeKinds = new Set(['PHONE_CODE', 'PASSWORD', 'EMAIL_ADDRESS', 'EMAIL_CODE']);
const safeMessages = {
  INVALID_ARGUMENT: 'Invalid session request.',
  UNAUTHENTICATED: 'Authentication failed.',
  PERMISSION_DENIED: 'Permission denied.',
  ALREADY_EXISTS: 'Session already exists.',
  NOT_FOUND: 'Session not found.',
  FAILED_PRECONDITION: 'Session cannot be used.',
  ABORTED: 'Session operation interrupted.',
  RESOURCE_EXHAUSTED: 'Session request limit reached.',
  UNAVAILABLE: 'Session service unavailable.',
  CANCELLED: 'Session request cancelled.',
  DEADLINE_EXCEEDED: 'Session request expired.',
  INTERNAL: 'Session operation failed.',
};

function rpcError(code) {
  const key = typeof code === 'string' && Object.hasOwn(safeMessages, code) ? code : 'INTERNAL';
  return { code: grpc.status[key], details: safeMessages[key] };
}

function digest(value) {
  return createHash('sha256').update(value).digest();
}

function validField(value, maxBytes) {
  return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= maxBytes;
}

function createSession(call, handlers, activeLogins) {
  const controller = new AbortController();
  let started = false;
  let ended = false;
  let finished = false;
  let question;

  function finish() {
    finished = true;
    clearTimeout(deadline);
    activeLogins.delete(fail);
  }

  function fail(code) {
    if (finished) return;
    finish();
    const error = Object.assign(new Error('Login interrupted.'), { code });
    controller.abort(error);
    question?.reject(error);
    question = undefined;
    if (!call.cancelled) call.emit('error', rpcError(code));
  }

  async function ask(kind) {
    controller.signal.throwIfAborted();
    if (finished || question || !challengeKinds.has(kind)) {
      throw Object.assign(new Error('Invalid challenge.'), { code: 'INTERNAL' });
    }
    if (ended) throw Object.assign(new Error('Request stream ended.'), { code: 'INVALID_ARGUMENT' });
    const pending = Promise.withResolvers();
    question = pending;
    call.write({ challenge: { kind } });
    return pending.promise;
  }

  async function run(start) {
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
      fail(error?.code);
    }
  }

  const deadline = setTimeout(() => fail('DEADLINE_EXCEEDED'), 5 * 60_000);
  deadline.unref();
  activeLogins.add(fail);
  call.on('cancelled', () => fail('CANCELLED'));
  call.on('error', () => fail('CANCELLED'));
  call.on('end', () => {
    ended = true;
    if (!started || question) fail('INVALID_ARGUMENT');
  });
  call.on('data', request => {
    if (finished) return;
    if (!started && request.payload === 'start' &&
        validField(request.start.accountName, 64) && validField(request.start.phoneNumber, 64)) {
      started = true;
      void run(request.start);
    } else if (request.payload === 'answer' && question && validField(request.answer.value, 4096)) {
      const pending = question;
      question = undefined;
      pending.resolve(request.answer.value);
    } else {
      fail('INVALID_ARGUMENT');
    }
  });
}

export async function startGrpcServer({ host, port, token, handlers, credentials }) {
  if (typeof token !== 'string' || !token.trim()) throw new Error('A gRPC authentication token is required.');
  const expected = digest('Bearer ' + token);
  function authenticated(call) {
    const values = call.metadata.get('authorization');
    return values.length === 1 && typeof values[0] === 'string' && timingSafeEqual(digest(values[0]), expected);
  }

  const activeLogins = new Set();
  const server = new grpc.Server({ 'grpc.max_receive_message_length': 8192 });
  server.addService(TelegramSessions.service, {
    createSession(call) {
      if (!authenticated(call)) {
        call.emit('error', rpcError('UNAUTHENTICATED'));
        return;
      }
      createSession(call, handlers, activeLogins);
    },
    async connectSession(call, callback) {
      if (!authenticated(call)) return callback(rpcError('UNAUTHENTICATED'));
      const { accountName } = call.request;
      if (!validField(accountName, 64)) return callback(rpcError('INVALID_ARGUMENT'));
      try {
        const result = await handlers.connect({ accountName });
        callback(null, result);
      } catch (error) {
        callback(rpcError(error?.code));
      }
    },
  });
  const hostname = host.includes(':') && !host.startsWith('[') ? '[' + host + ']' : host;
  const boundPort = await new Promise((resolve, reject) => {
    server.bindAsync(hostname + ':' + port, credentials ?? grpc.ServerCredentials.createInsecure(),
      (error, actualPort) => error ? reject(error) : resolve(actualPort));
  });

  let shutdown;
  function stop() {
    return shutdown ??= new Promise(resolve => {
      for (const fail of activeLogins) fail('UNAVAILABLE');
      const timer = setTimeout(() => {
        server.forceShutdown();
        resolve();
      }, 2000);
      server.tryShutdown(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  return { port: boundPort, stop };
}
