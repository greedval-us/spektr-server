export const APPROVAL_CODE_BYTES = 4;
export const APPROVAL_CODE_PATTERN = new RegExp(`^[A-F0-9]{${APPROVAL_CODE_BYTES * 2}}$`);
export const ENROLLMENT_PROOF_BYTES = 32;
export const ENROLLMENT_PROOF_PATTERN = new RegExp(`^[a-f0-9]{${ENROLLMENT_PROOF_BYTES * 2}}$`);
// The optional CLI verifier is a SHA-256 digest, independent of the proof's length.
export const PROOF_HASH_PATTERN = /^[a-f0-9]{64}$/;

export const clientAccessLimits = Object.freeze({
  maxRequests: 64,
  maxRequestsPerPeer: 8,
  maxConcurrentCalls: 8,
  approvalCodeAttempts: 3,
});
