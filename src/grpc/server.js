import { ClientReleases } from '../modules/updates/releases.ts';
import { updateHandlers } from './client-updates.ts';
import { fileURLToPath } from 'node:url';
import grpc from '@grpc/grpc-js';
import loader from '@grpc/proto-loader';
import { grpcLimits } from '../config/network.js';
import { createLoginStreams } from './session-login.ts';
import { loginChallengeKinds } from '../contracts/telegram.js';
import { sessionHandlers } from './session-handlers.ts';
import { requireAuthorization, unary } from './rpc.ts';

/** @param {string} filename @param {loader.Options} [options] */
function loadProtocol(filename, options) {
  const file = fileURLToPath(new URL('../../proto/spektr/v1/' + filename, import.meta.url));
  return grpc.loadPackageDefinition(loader.loadSync(file, options));
}

const telegram = /** @type {grpc.GrpcObject & import('../../.cache/grpc/telegram_sessions.js').ProtoGrpcType} */ (
  loadProtocol('telegram_sessions.proto', { oneofs: true }));
const { TelegramSessions, LoginChallenge } = telegram.spektr.v1;
const enrollment = /** @type {grpc.GrpcObject & import('../../.cache/grpc/client_access.js').ProtoGrpcType} */ (
  loadProtocol('client_access.proto'));
const { ClientAccess } = enrollment.spektr.v1;

/** @param {{
 * host: string, port: number, token: string,
 * releases?: ClientReleases,
 * handlers: import('./session-handlers.ts').Handlers,
 * credentials?: grpc.ServerCredentials | undefined,
 * clientAccess?: ReturnType<typeof import('./client-access.js').createClientAccess>,
 * }} options */
export async function startGrpcServer({ host, port, token, handlers, credentials, clientAccess, releases = new ClientReleases('config/updates') }) {
  const authorize = requireAuthorization(token, clientAccess);
  const logins = createLoginStreams(handlers, authorize, loginChallengeKinds(LoginChallenge));
  const server = new grpc.Server({ 'grpc.max_receive_message_length': grpcLimits.maxRequestBytes });

  server.addService(enrollment.spektr.v1.ClientUpdates.service, updateHandlers(releases, authorize));
  if (clientAccess) {
    /** @type {import('../../.cache/grpc/spektr/v1/ClientAccess.js').ClientAccessHandlers['RequestAccess']} */
    const handle = unary(call => clientAccess.request(call.request, call.getPeer()));
    server.addService(ClientAccess.service, {
      requestAccess: handle,
    });
  }
  server.addService(TelegramSessions.service, sessionHandlers(handlers, authorize, logins, TelegramSessions.service));
  const hostname = host.includes(':') && !host.startsWith('[') ? '[' + host + ']' : host;
  /** @type {number} */
  const boundPort = await new Promise((resolve, reject) => {
    server.bindAsync(hostname + ':' + port, credentials ?? grpc.ServerCredentials.createInsecure(),
      (error, actualPort) => error ? reject(error) : resolve(actualPort));
  });

  /** @type {Promise<void> | undefined} */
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
