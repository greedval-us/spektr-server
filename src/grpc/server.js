import { fileURLToPath } from 'node:url';
import grpc from '@grpc/grpc-js';
import loader from '@grpc/proto-loader';
import { grpcLimits } from '../config/network.js';
import { createLoginStreams } from './session-login.js';
import { loginChallengeKinds } from '../contracts/telegram.js';
import { sessionHandlers } from './session-handlers.ts';
import { requireAuthorization, unary } from './rpc.js';

function loadProtocol(filename, options) {
  const file = fileURLToPath(new URL('../../proto/spektr/v1/' + filename, import.meta.url));
  return grpc.loadPackageDefinition(loader.loadSync(file, options)).spektr.v1;
}

const { TelegramSessions, LoginChallenge } = loadProtocol('telegram_sessions.proto', { oneofs: true });
const { ClientAccess } = loadProtocol('client_access.proto');

export async function startGrpcServer({ host, port, token, handlers, credentials, clientAccess }) {
  const authorize = requireAuthorization(token, clientAccess);
  const logins = createLoginStreams(handlers, authorize, loginChallengeKinds(LoginChallenge));
  const server = new grpc.Server({ 'grpc.max_receive_message_length': grpcLimits.maxRequestBytes });

  if (clientAccess) {
    server.addService(ClientAccess.service, {
      requestAccess: unary(call => clientAccess.request(call.request, call.getPeer())),
    });
  }
  server.addService(TelegramSessions.service, sessionHandlers(handlers, authorize, logins, TelegramSessions.service));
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
