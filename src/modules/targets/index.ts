import type { Pool } from 'pg';
import { reserveNextTarget, type Planning } from './infrastructure/postgres/join-queue.ts';
import { processTargetRemoval, reconcileSharedChat } from './infrastructure/queue-maintenance.ts';
import { createTargetCommands } from './application/commands.ts';
import { createTargetQueries } from './application/queries.ts';
import { JoinCoordinator } from './application/join-coordinator.ts';
import { QueueScheduler } from './application/queue-scheduler.ts';
import { TargetBatchImporter } from './application/batch-importer.ts';
import { PostgresTargets } from './infrastructure/postgres-targets.ts';
import { telegramGateway, type TelegramMonitor } from './infrastructure/telegram-gateway.ts';
import type { Session } from './domain/target.ts';
import type { MembershipDirectory } from './ports/accounts.ts';

interface TargetDependencies {
  pool: Pool;
  planning?: Planning;
  monitor: TelegramMonitor;
  assignmentProbes?: MembershipDirectory['assignmentProbes'];
  isReadyForAssignment?: MembershipDirectory['ready'];
  listSavedSessions?: () => Promise<string[]>;
  refreshSessionMemberships?: (session: Session) => void;
  joinAttemptIntervalSeconds?: number;
  sharedChatIds?: string[];
  sharedChatRetryMs?: number | undefined;
  onMembershipsChanged?: () => Promise<void>;
}

export function createTargetService({ pool, monitor, planning, assignmentProbes, isReadyForAssignment = () => true, listSavedSessions,
  refreshSessionMemberships, joinAttemptIntervalSeconds, sharedChatIds = [], sharedChatRetryMs, onMembershipsChanged }: TargetDependencies) {
  const directory: MembershipDirectory = {
    online: fallback => monitor?.connectedSessions?.() ?? (fallback ? [fallback] : []),
    ready: isReadyForAssignment,
    ...(assignmentProbes && { assignmentProbes }),
    ...(refreshSessionMemberships && { refresh: refreshSessionMemberships }),
    async savedAndOnline(online) {
      if (!listSavedSessions) return null;
      return [...new Set([...await listSavedSessions(), ...online.map(session => session.accountName)])];
    },
  };
  const repository = new PostgresTargets(pool, joinAttemptIntervalSeconds);
  const { importOne, ...commands } = createTargetCommands(repository, directory);
  const { join } = new JoinCoordinator(repository, telegramGateway(monitor), directory);
  const batch = new TargetBatchImporter({
    add: importOne,
    insertPending: repository.insertPending,
    refresh: force => directory.ready(directory.online(), force),
  });
  const scheduler = new QueueScheduler({
    connectedSessions: directory.online,
    ...(refreshSessionMemberships && { refreshSessionMemberships }),
    ...(onMembershipsChanged && { onMembershipsChanged }),
    processRemoval: () => processTargetRemoval(pool, monitor),
    reconcileShared: online => reconcileSharedChat(pool, monitor, online, sharedChatIds, sharedChatRetryMs),
    reserve: preferApproval => reserveNextTarget(pool, directory.online, directory.ready, assignmentProbes, planning, preferApproval),
    join,
  });
  return { ...commands, ...createTargetQueries(repository), addBatch: batch.run, join, processNext: scheduler.processNext };
}
