export const replyAttemptLimit = 8;
export const reviewableReasons = ['missing','root_missing','root_unverified','request_failed'] as const;

export function replyDisposition(reason: string) {
  switch (reason) {
    case 'access': case 'root_restricted': case 'paused': return 'blocked';
    case 'missing': case 'root_missing': return 'missing';
    case 'request_failed': case 'transient': return 'transient';
    case 'queued': return 'pending';
    default: return 'review';
  }
}
