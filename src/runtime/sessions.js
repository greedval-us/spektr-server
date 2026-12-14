import { listAccountNames } from '../config/index.js';
import { listSessionInfo, setSessionParticipation } from '../modules/sessions/infrastructure/postgres/participation.js';
import { removeSessionData } from '../modules/sessions/infrastructure/postgres/remove-session.js';
import { createSessionErrorReader } from '../modules/sessions/infrastructure/postgres/session-errors.js';
import { createSessionService } from '../modules/sessions/index.ts';
import { SessionCatalog } from '../modules/sessions/infrastructure/files.js';
import { createGuardedLogin } from '../modules/sessions/infrastructure/telegram/login-guard.js';

/** @param {import('pg').Pool} pool
 * @param {{
 *   directory: string, apiId: number | undefined, apiHash: string | undefined,
 *   sessionScanConcurrency?: number | undefined,
 *   monitor: import('../telegram/types.ts').TelegramMonitor,
 *   supervisor: import('../modules/sessions/application/session-supervisor.ts').SessionSupervisor,
 *   memberships: ReturnType<typeof import('../modules/sessions/memberships.js').createMembershipService>,
 *   cleanup: ReturnType<typeof import('../modules/sessions/application/cleanup.js').createCleanupService>,
 *   capture: ReturnType<typeof import('../modules/capture/index.ts').createCaptureService>,
 *   recordError: ReturnType<typeof import('../modules/sessions/infrastructure/postgres/telegram-errors.js').createTelegramErrorRecorder>,
 *   worker: Pick<ReturnType<typeof import('../modules/targets/application/join-worker.js').createJoinWorker>, 'wake'>
 * }} options */
export function createSessionRuntime(pool, { directory, apiId, apiHash, sessionScanConcurrency,
  monitor, supervisor, memberships, cleanup, capture, recordError, worker }) {
  const sessions = createSessionService({
    withRemovalLock: monitor.withRemovalLock,
    directory, ...(apiId && apiHash ? { apiId, apiHash } : {}),
    authorize: createGuardedLogin(pool, { directory, recordError }),
    async prepareRemoval(accountName) {
      await monitor.releaseInactive(accountName);
      supervisor.forget(accountName);
      await cleanup.forget(accountName);
      await memberships.forget(accountName);
    },
    async removeData(accountName, remaining) {
      const result = await removeSessionData(pool, accountName, remaining);
      await capture.refreshAccount(accountName);
      worker.wake();
      return result;
    },
    async changeParticipation(request) {
      const session = await setSessionParticipation(pool, monitor, request);
      worker.wake();
      return session;
    },
    async connect(account) {
      const connected = await supervisor.connect(account.name, () => monitor.connect(account));
      memberships.connected(connected);
      worker.wake();
      return connected;
    },
  });
  const sessionCatalog = new SessionCatalog(directory, (names, online) => listSessionInfo(pool, names, online, true),
    sessionScanConcurrency);
  return {
    sessions,
    listSessionErrors: createSessionErrorReader(pool, {
      listNames: () => listAccountNames(directory, 'all'),
      /** @param {string} name */
      onlineId: name => monitor.connectedSessions().find(session => session.accountName === name)?.userId,
    }),
    listSessions: () => sessionCatalog.list(monitor.connectedSessions()),
  };
}
