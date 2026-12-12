import { cleanupReply } from './cleanup.ts';
import { fileURLToPath } from 'node:url';
import grpc from '@grpc/grpc-js';
import loader from '@grpc/proto-loader';
import { grpcLimits } from '../config/network.js';
import { failure } from '../errors.js';
import { positiveId } from '../request-validation.js';
import { telegramConfig } from '../config/telegram.js';
import { createLoginStreams } from './session-login.js';
import { loginChallengeKinds } from '../contracts/telegram.js';
import { targetHandlers } from './target-handlers.js';
import { boundedPage, streamMatch } from './match-pages.js';
import { catalogHandlers } from './catalog-handlers.js';
import { participationError, requireAuthorization, unary, validField } from './rpc.js';

function loadProtocol(filename, options) {
  const file = fileURLToPath(new URL('../../proto/spektr/v1/' + filename, import.meta.url));
  return grpc.loadPackageDefinition(loader.loadSync(file, options)).spektr.v1;
}

const { TelegramSessions, LoginChallenge } = loadProtocol('telegram_sessions.proto', { oneofs: true });
const { ClientAccess } = loadProtocol('client_access.proto');
const serializePage = TelegramSessions.service.ListMatches.responseSerialize;

export async function startGrpcServer({ host, port, token, handlers, credentials, clientAccess }) {
  const authorize = requireAuthorization(token, clientAccess);
  const logins = createLoginStreams(handlers, authorize, loginChallengeKinds(LoginChallenge));
  const server = new grpc.Server({ 'grpc.max_receive_message_length': grpcLimits.maxRequestBytes });

  function secured(invoke, formatError) {
    return unary(async call => {
      const viewer = await authorize(call);
      return invoke(call.request, viewer, call);
    }, formatError);
  }

  if (clientAccess) {
    server.addService(ClientAccess.service, {
      requestAccess: unary(call => clientAccess.request(call.request, call.getPeer())),
    });
  }
  server.addService(TelegramSessions.service, {
    ping: secured(() => ({})),
    listMatches: secured(async (request, viewer) => boundedPage(await handlers.matchFeed.list(request, viewer), serializePage)),
    streamMatch: streamMatch(authorize, handlers.matchFeed, serializePage),
    getMatchUnreadCount: secured((_request, viewer) => handlers.matchViews.count(viewer)),
    markMatchesViewed: secured(({ ids = [] }, viewer) => handlers.matchViews.mark(viewer, { ids })),
    ...catalogHandlers(handlers, secured, authorize, TelegramSessions.service),
    ...targetHandlers(handlers, secured),
    createSession: logins.handle,
    connectSession: secured(({ accountName }) => {
      if (!validField(accountName, telegramConfig.maxAccountNameLength)) throw failure('INVALID_ARGUMENT');
      return handlers.connect({ accountName });
    }),
    deleteSession: secured(() => { throw failure('FAILED_PRECONDITION'); }),
    deleteSessionChecked: secured(request => handlers.remove(request)),
    listSessions: secured(() => handlers.listSessions()),
    listSessionErrors: secured(request => handlers.listSessionErrors(request)),
    previewSessionCleanup: secured(request => handlers.cleanup.preview(request)),
    cleanSession: secured(async request => cleanupReply(await handlers.cleanup.start(request))),
    getSessionCleanup: secured(async request => cleanupReply(await handlers.cleanup.status(request))),
    setParticipation: secured(() => { throw failure('FAILED_PRECONDITION'); }),
    setParticipationChecked: secured(request => {
      positiveId(request.expectedUserId);
      if (typeof request.enabled !== 'boolean' || !validField(request.accountName, telegramConfig.maxAccountNameLength)) {
        throw failure('INVALID_ARGUMENT');
      }
      return handlers.setParticipation(request);
    }, participationError),
  });
  const hostname = host.includes(':') && !host.startsWith('[') ? '[' + host + ']' : host;
  const boundPort = await new Promise((resolve, reject) => {
    server.bindAsync(hostname + ':' + port, credentials ?? grpc.ServerCredentials.createInsecure(),
      (error, actualPort) => error ? reject(error) : resolve(actualPort));
  });

  let shutdown;
  function stop() {
    return shutdown ??= new Promise(resolve => {
      logins.stop();
      const timer = setTimeout(() => {
        server.forceShutdown();
        resolve();
      }, grpcLimits.shutdownGraceMs);
      server.tryShutdown(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  return { port: boundPort, stop };
}
