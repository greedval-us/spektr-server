import { readFile } from 'node:fs/promises';
import grpc from '@grpc/grpc-js';
import { grpcToken } from '../config/secrets.js';

export async function grpcConfig(env, directory) {
  const port = Number(env.GRPC_PORT || 50051);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('GRPC_PORT должен быть целым числом от 1 до 65535');
  }
  const cert = env.GRPC_TLS_CERT_FILE;
  const key = env.GRPC_TLS_KEY_FILE;
  if (Boolean(cert) !== Boolean(key)) {
    throw new Error('Для TLS укажите GRPC_TLS_CERT_FILE и GRPC_TLS_KEY_FILE');
  }
  let credentials;
  if (cert) {
    const [cert_chain, private_key] = await Promise.all([readFile(cert), readFile(key)]);
    credentials = grpc.ServerCredentials.createSsl(null, [{ cert_chain, private_key }]);
  }
  const token = await grpcToken(directory, env.GRPC_TOKEN);
  return { port, host: env.GRPC_HOST || '127.0.0.1', token, credentials };
}
