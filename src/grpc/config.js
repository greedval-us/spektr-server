import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { networkDefaults, readPort } from '../config/network.js';
import { isLoopbackAddress } from '../contracts/transport.js';
import { grpcToken } from '../config/secrets.js';

/** @param {NodeJS.ProcessEnv} env @param {string} directory */
export async function grpcConfig(env, directory) {
  const port = readPort(env, 'GRPC_PORT', networkDefaults.grpcPort);
  const host = env.GRPC_HOST || networkDefaults.host;
  const cert = env.GRPC_TLS_CERT_FILE;
  const key = env.GRPC_TLS_KEY_FILE;
  if (env.GRPC_BIND_IP && !isIP(env.GRPC_BIND_IP)) throw new Error('GRPC_BIND_IP должен содержать IP-адрес сетевого интерфейса');
  // Only Compose supplies a separate host-side publication address.
  // For direct launches GRPC_BIND_IP in a shared .env must not mask the listener.
  if (env.GRPC_PUBLISHED_IP && !isIP(env.GRPC_PUBLISHED_IP)) throw new Error('Некорректный адрес публикации gRPC');
  const address = env.GRPC_PUBLISHED_IP || host;
  const local = address === 'localhost' || isLoopbackAddress(address);
  if (!local && !cert) throw new Error('Для публикации gRPC в сети настройте GRPC_TLS_CERT_FILE и GRPC_TLS_KEY_FILE');
  if (Boolean(cert) !== Boolean(key)) {
    throw new Error('Для TLS укажите GRPC_TLS_CERT_FILE и GRPC_TLS_KEY_FILE');
  }
  /** @type {import('@grpc/grpc-js').ServerCredentials | undefined} */
  let credentials;
  if (cert && key) {
    // The client/server contract check validates addresses without installing the gRPC runtime.
    const { default: grpc } = await import('@grpc/grpc-js');
    const [cert_chain, private_key] = await Promise.all([readFile(cert), readFile(key)]);
    credentials = grpc.ServerCredentials.createSsl(null, [{ cert_chain, private_key }]);
  }
  const token = await grpcToken(directory, env.GRPC_TOKEN);
  return { port, host, token, credentials };
}
