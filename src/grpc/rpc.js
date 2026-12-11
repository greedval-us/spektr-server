import { createHash, timingSafeEqual } from 'node:crypto';
import grpc from '@grpc/grpc-js';
import { rpcErrorMessages } from '../resources/errors.js';

const bearerPrefix = 'Bearer ';
const participationReasons = new Set(['cleanup_running', 'session_offline', 'identity_conflict', 'session_busy', 'telegram_wait', 'telegram_restricted']);

function digest(value) {
  return createHash('sha256').update(value).digest();
}

export function rpcError(code) {
  const key = typeof code === 'string' && Object.hasOwn(rpcErrorMessages, code) ? code : 'INTERNAL';
  return { code: grpc.status[key], details: rpcErrorMessages[key] };
}

export function participationError(error) {
  const reply = rpcError(error?.code);
  if (reply.code === grpc.status.FAILED_PRECONDITION && participationReasons.has(error?.participationReason)) {
    reply.metadata = new grpc.Metadata();
    reply.metadata.set('spektr-participation-reason', error.participationReason);
  }
  return reply;
}

export function validField(value, maxBytes) {
  return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= maxBytes;
}

export function requireAuthorization(token, clientAccess) {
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

export function unary(invoke, formatError = error => rpcError(error?.code)) {
  return async (call, callback) => {
    try {
      callback(null, await invoke(call));
    } catch (error) {
      callback(formatError(error));
    }
  };
}
