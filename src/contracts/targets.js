// Values travel as strings in API v1. Keep unknown statuses displayable by older clients.
export const targetStatus = Object.freeze({
  pending: 'pending',
  assigned: 'assigned',
  joining: 'joining',
  awaitingApproval: 'awaiting_approval',
  joined: 'joined',
  alreadyMember: 'already_member',
  left: 'left',
  failed: 'failed',
  needsInvite: 'needs_invite',
  removing: 'removing',
  removeFailed: 'remove_failed',
  removed: 'removed',
});

// This status is derived from a newer full scan and is never persisted.
export const targetListStatus = Object.freeze({ ...targetStatus, membershipMissing: 'membership_missing' });

const s = targetStatus;
/** @type {Set<string>} */
const joining = new Set([s.pending, s.assigned, s.joining]);

/** @param {string} status */
export const canAttemptJoin = status => joining.has(status);
/** @param {string} status */
export const isScheduled = status => canAttemptJoin(status) || status === s.awaitingApproval;
/** @param {string} status */
export const isCovered = status => status === s.joined || status === s.alreadyMember;
/** @param {string} status */
export const isRemovalResult = status => status === s.removing || status === s.removeFailed || status === s.removed;
/** @param {string} status */
export const canRetryJoin = status => status === s.failed || status === targetListStatus.membershipMissing;
/** @param {string} status */
export const canRequestRemoval = status => status !== s.removing && status !== s.removed;
