import type { Pool } from 'pg';
import { joinWorkerSchedule } from '../../../config/telegram.js';
import { withNextRemoval } from './postgres/target-removals.js';
import { withNextSharedChat } from './postgres/shared-chats.ts';
import { executeRemoval } from '../application/removal.ts';
import { resolveSharedChat } from '../application/shared-chat.ts';
import { isOperationError, type Session } from '../domain/target.ts';
import type { RemovalJob, RemovalStore, SharedChat, SharedChatStore } from '../ports/maintenance.ts';
import type { TelegramMonitor } from './telegram-gateway.ts';

export async function processTargetRemoval(pool: Pool, monitor: TelegramMonitor) {
  const online = monitor.connectedSessions();
  if (!online.length) return false;
  return withNextRemoval(pool, online, (job: RemovalJob, store: RemovalStore, signal: AbortSignal) =>
    executeRemoval(job, store, name => monitor.targetAccount(name, signal)));
}

export async function reconcileSharedChat(pool: Pool, monitor: TelegramMonitor, online: Session[],
  allowed: string[], retryMs: number = joinWorkerSchedule.sharedChatRetryMs) {
  try {
    return await withNextSharedChat(pool, online, allowed, retryMs,
      (job: SharedChat, store: SharedChatStore, signal: AbortSignal) =>
        resolveSharedChat(job, store, name => monitor.targetAccount(name, signal)));
  } catch (error) {
    if (isOperationError(error) && error.code === 'ABORTED') return false;
    throw error;
  }
}
