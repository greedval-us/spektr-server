import { rpcErrorName, safeError } from './group-errors.js';

const transientRpc = new Set(['RPC_CALL_FAIL', 'RPC_MCGET_FAIL', 'INTERNAL']);
const codes = ['ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'EPIPE', 'ENETUNREACH',
  'EHOSTUNREACH', 'ETIMEDOUT', 'ENOTFOUND'] as const;
const transport = new Set<string>(codes);

function codeOf(error: unknown): unknown {
  return error && typeof error === 'object' && 'code' in error ? error.code : undefined;
}

export function isTransportCode(code: unknown): code is typeof codes[number] {
  return typeof code === 'string' && transport.has(code);
}

export function connectionTimeout(error: unknown) {
  if (!error || typeof error !== 'object') return false;
  return ('name' in error && error.name === 'TimeoutError') ||
    ('message' in error && typeof error.message === 'string' &&
      /^Connection to .+ timed out after [\d.]+s$/.test(error.message));
}

// Only side-effect-free reads may use this classification to retry.
export function transientReason(error: unknown) {
  if (!error || typeof error !== 'object' || ('name' in error && error.name === 'AbortError')) return;
  const failure = safeError(error);
  if (failure.code === 'DEADLINE_EXCEEDED') return 'TIMEOUT';
  if (failure.code !== 'UNAVAILABLE') return;
  const name = rpcErrorName(error);
  const rpcCode = codeOf(error);
  if (name === 'RPC_ERROR' && (rpcCode === 500 || rpcCode === '500')) return name;
  if (!name && error instanceof Error && error.message === 'TIMEOUT') return 'TIMEOUT';
  if (name) return transientRpc.has(name) ? name : undefined;
  const code = rpcCode ?? ('cause' in error ? codeOf(error.cause) : undefined);
  if (isTransportCode(code)) return code;
  if (connectionTimeout(error)) return 'TIMEOUT';
}
