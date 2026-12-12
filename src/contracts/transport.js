export const APPROVAL_CODE_BYTES = 4;
export const APPROVAL_CODE_PATTERN = new RegExp(`^[A-F0-9]{${APPROVAL_CODE_BYTES * 2}}$`);
export const ENROLLMENT_PROOF_BYTES = 32;
export const ENROLLMENT_PROOF_PATTERN = new RegExp(`^[a-f0-9]{${ENROLLMENT_PROOF_BYTES * 2}}$`);

export const networkDefaults = Object.freeze({
  host: '127.0.0.1', httpPort: 3000, grpcPort: 50051,
});
export const healthEndpoint = Object.freeze({
  path: '/health', timeoutMs: 5_000,
  ok: Object.freeze({ code: 200, status: 'ok' }),
  unavailable: Object.freeze({ code: 503, status: 'database_unavailable' }),
});
export const transportLimits = Object.freeze({
  maxRequestBytes: 8 * 1024,
  maxFeedPageBytes: 4 * 1024 * 1024,
  loginTimeoutMs: 5 * 60_000,
});

export const rpcMetadata = Object.freeze({
  ruleId: 'spektr-rule-id',
  ruleVersion: 'spektr-rule-version',
  participation: 'spektr-participation-reason',
  retryAfter: 'spektr-retry-after-seconds',
  login: 'spektr-login-reason',
});

export const participationReasons = Object.freeze([
  'cleanup_running', 'session_offline', 'identity_conflict', 'session_busy', 'telegram_wait', 'telegram_restricted',
]);

export const loginReasons = Object.freeze({
  invalid_answer: 'UNAUTHENTICATED',
  expired_code: 'DEADLINE_EXCEEDED',
  unregistered: 'FAILED_PRECONDITION',
});

export const cleanupReasons = Object.freeze({
  interrupted: 'interrupted', remaining: 'remaining', sync: 'sync_failed', limited: 'rate_limited', unresolved: 'unresolved',
});

/** @param {unknown} ip */
export function isLoopbackAddress(ip) {
  if (typeof ip !== 'string') return false;
  if (ip.startsWith('127.')) {
    const octets = ip.split('.');
    return octets.length === 4 && octets.every(part => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255);
  }
  if (!ip.includes(':') || !/^[\da-f:.]+$/i.test(ip)) return false;
  try {
    return new URL(`http://[${ip}]`).hostname === '[::1]';
  } catch {
    return false;
  }
}

export const cleanupStatuses = Object.freeze({
  idle: 'idle', queued: 'queued', running: 'running', succeeded: 'succeeded', partial: 'partial', failed: 'failed',
});

/** @param {unknown} status @returns {status is keyof typeof cleanupStatuses} */
export function isCleanupStatus(status) {
  return typeof status === 'string' && Object.hasOwn(cleanupStatuses, status);
}

/** @param {unknown} status */
export function isCleanupActive(status) {
  return status === cleanupStatuses.queued || status === cleanupStatuses.running;
}
