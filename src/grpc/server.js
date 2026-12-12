import { fileURLToPath } from 'node:url';
import grpc from '@grpc/grpc-js';
import loader from '@grpc/proto-loader';
import { grpcLimits } from '../config/network.js';
import { failure } from '../errors.js';
import { telegramConfig } from '../config/telegram.js';
import { createLoginStreams } from './session-login.js';
import { addTargetBatch } from './target-import.js';
import { boundedPage, streamMatch } from './match-pages.js';
import { participationError, requireAuthorization, unary, validField } from './rpc.js';

function loadProtocol(filename, options) {
  const file = fileURLToPath(new URL('../../proto/spektr/v1/' + filename, import.meta.url));
  return grpc.loadPackageDefinition(loader.loadSync(file, options)).spektr.v1;
}

const { TelegramSessions } = loadProtocol('telegram_sessions.proto', { oneofs: true });
const { ClientAccess } = loadProtocol('client_access.proto');
const serializePage = TelegramSessions.service.ListMatches.responseSerialize;

export async function startGrpcServer({ host, port, token, handlers, credentials, clientAccess }) {
  const authorize = requireAuthorization(token, clientAccess);
  const logins = createLoginStreams(handlers, authorize);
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
    listRules: secured(request => handlers.ruleCatalog.listRules(request)),
    saveRule: secured(request => handlers.ruleCatalog.saveRule(request)),
    importRules: secured(request => handlers.ruleCatalog.importRules(request)),
    deleteRule: secured(request => handlers.ruleCatalog.deleteRule(request)),
    saveCollection: secured(request => handlers.ruleCatalog.saveCollection(request)),
    deleteCollection: secured(request => handlers.ruleCatalog.deleteCollection(request)),
    createSession: logins.handle,
    connectSession: secured(({ accountName }) => {
      if (!validField(accountName, telegramConfig.maxAccountNameLength)) throw Object.assign(new Error(), { code: 'INVALID_ARGUMENT' });
      return handlers.connect({ accountName });
    }),
    deleteSession: secured(() => { throw failure('FAILED_PRECONDITION'); }),
    deleteSessionChecked: secured(request => handlers.remove(request)),
    listSessions: secured(() => handlers.listSessions()),
    listSessionErrors: secured(request => handlers.listSessionErrors(request)),
    previewSessionCleanup: secured(request => handlers.cleanup.preview(request)),
    cleanSession: secured(request => handlers.cleanup.start(request)),
    getSessionCleanup: secured(request => handlers.cleanup.status(request)),
    listTargets: secured(request => handlers.targets.list(request)),
    listSessionTargets: secured(request => handlers.targets.listSession(request)),
    listSessionMemberships: secured(request => handlers.listSessionMemberships(request)),
    getSessionMembership: secured(request => handlers.getSessionMembership(request)),
    listCaptureScenarios: secured(() => handlers.capture.list()),
    saveCaptureScenario: secured(request => handlers.capture.save(request)),
    deleteCaptureScenario: secured(request => handlers.capture.remove(request)),
    getChatCapture: secured(request => handlers.capture.get(request)),
    setChatCapture: secured(request => handlers.capture.assign(request)),
    addTarget: secured(request => handlers.targets.add(request)),
    addTargets: secured((request, _viewer, call) =>
      addTargetBatch(request, handlers.targets.add, () => call.cancelled)),
    retryTarget: secured(request => handlers.targets.retry(request)),
    deleteTarget: secured(request => {
      const { id, expectedAccountName, expectedChatId } = request;
      if (request.selection === 'id') {
        const selection = { id };
        if (expectedAccountName !== undefined) selection.expectedAccountName = expectedAccountName;
        if (expectedChatId !== undefined) selection.expectedChatId = expectedChatId;
        return handlers.targets.remove(selection);
      }
      if (request.selection === 'membership' && expectedAccountName === undefined && expectedChatId === undefined) {
        return handlers.targets.remove(request.membership);
      }
      throw Object.assign(new Error(), { code: 'INVALID_ARGUMENT' });
    }),
    setParticipation: secured(request => {
      if (typeof request.enabled !== 'boolean' || !validField(request.accountName, telegramConfig.maxAccountNameLength)) {
        throw Object.assign(new Error(), { code: 'INVALID_ARGUMENT' });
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
