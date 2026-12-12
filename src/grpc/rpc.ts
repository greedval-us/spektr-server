import { participationReasons, rpcMetadata } from '../contracts/transport.js';
import { createHash, timingSafeEqual } from 'node:crypto';
import grpc from '@grpc/grpc-js';
import { rpcErrorMessages } from '../resources/errors.js';
import type { createClientAccess } from './client-access.js';
import { errorCode } from '../errors.js';

type ClientAccess = ReturnType<typeof createClientAccess>;
export type Authorize = (call: { metadata: grpc.Metadata }) => Promise<string>;
type RpcError = { code: grpc.status; details: string; metadata?: grpc.Metadata };

const bearerPrefix = 'Bearer ';

function digest(value: string) {
  return createHash('sha256').update(value).digest();
}

export function rpcError(code: unknown): RpcError {
  const key = typeof code === 'string' && Object.hasOwn(rpcErrorMessages, code) ? code as keyof typeof rpcErrorMessages : 'INTERNAL';
  return { code: grpc.status[key], details: rpcErrorMessages[key] };
}

export function participationError(error: unknown) {
  const reply = rpcError(errorCode(error));
  const reason = error && typeof error === 'object' && 'participationReason' in error ? error.participationReason : undefined;
  if (reply.code === grpc.status.FAILED_PRECONDITION && typeof reason === 'string' && participationReasons.includes(reason)) {
    reply.metadata = new grpc.Metadata();
    reply.metadata.set(rpcMetadata.participation, reason);
  }
  return reply;
}

export function validField(value: unknown, maxBytes: number): value is string {
  return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= maxBytes;
}

export function requireAuthorization(token: string, clientAccess?: Pick<ClientAccess, 'accepts'>): Authorize {
  if (typeof token !== 'string' || !token.trim()) throw new Error('A gRPC authentication token is required.');
  const expected = digest(bearerPrefix + token);
  return async call => {
    const values = call.metadata.get('authorization');
    const [header] = values;
    if (values.length === 1 && typeof header === 'string' && header.startsWith(bearerPrefix)) {
      const credentialHash = digest(header);
      if (timingSafeEqual(credentialHash, expected)) return 'server-admin';
      if (await clientAccess?.accepts(header.slice(bearerPrefix.length))) return credentialHash.toString('hex');
    }
    throw Object.assign(new Error(rpcErrorMessages.UNAUTHENTICATED), { code: 'UNAUTHENTICATED' });
  };
}

export function unary<Req, Res>(
  invoke: (call: grpc.ServerUnaryCall<Req, Res>) => Res | Promise<Res>,
  formatError: (error: unknown) => RpcError = error => rpcError(errorCode(error)),
): grpc.handleUnaryCall<Req, Res> {
  return async (call, callback) => {
    try {
      callback(null, await invoke(call));
    } catch (error) {
      callback(formatError(error));
    }
  };
}
