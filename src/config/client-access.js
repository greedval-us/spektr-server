export { APPROVAL_CODE_BYTES, APPROVAL_CODE_PATTERN, ENROLLMENT_PROOF_BYTES, ENROLLMENT_PROOF_PATTERN } from '../contracts/transport.js';
// The optional CLI verifier is a SHA-256 digest, independent of the proof's length.
export const PROOF_HASH_PATTERN = /^[a-f0-9]{64}$/;

export const clientAccessLimits = Object.freeze({
  maxRequests: 64,
  maxRequestsPerPeer: 8,
  maxConcurrentCalls: 8,
  approvalCodeAttempts: 3,
});
