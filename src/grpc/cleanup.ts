import type { CleanupProgress } from '../../.cache/grpc/spektr/v1/CleanupProgress.js';
import { cleanupMessages } from '../resources/cleanup.js';

// Rows created before reason codes were introduced already contain display text.
export function cleanupReply(progress: CleanupProgress): CleanupProgress {
  const code = progress.reason;
  if (!code || !Object.hasOwn(cleanupMessages, code)) return progress;
  return { ...progress, reasonCode: code, reason: cleanupMessages[code as keyof typeof cleanupMessages] };
}
