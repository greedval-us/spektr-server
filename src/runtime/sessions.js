import { listAccountNames } from '../config/index.js';
import { listSessionInfo, setSessionParticipation } from '../modules/sessions/infrastructure/postgres/participation.js';
import { removeSessionData } from '../modules/sessions/infrastructure/postgres/remove-session.js';
import { createSessionErrorReader } from '../modules/sessions/infrastructure/postgres/session-errors.js';
import { createSessionService } from '../modules/sessions/index.ts';
import { SessionCatalog } from '../modules/sessions/infrastructure/files.js';
import { createGuardedLogin } from '../modules/sessions/infrastructure/telegram/login-guard.js';

export function createSessionRuntime(pool, { directory, apiId, apiHash, monitor, memberships, cleanup, capture, recordError, worker }) {
  const sessions = createSessionService({
    withRemovalLock: monitor.withRemovalLock,
    directory, apiId, apiHash, authorize: createGuardedLogin(pool, { directory, recordError }),
    async prepareRemoval(accountName) {
      await monitor.releaseInactive(accountName);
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
      const connected = await monitor.connect(account);
      memberships.connected(connected);
      worker.wake();
      return connected;
    },
  });
  const sessionCatalog = new SessionCatalog(directory, (names, online) => listSessionInfo(pool, names, online));
  return {
    sessions,
    listSessionErrors: createSessionErrorReader(pool, {
      listNames: () => listAccountNames(directory, 'all'),
      onlineId: name => monitor.connectedSessions().find(session => session.accountName === name)?.userId,
    }),
    listSessions: () => sessionCatalog.list(monitor.connectedSessions()),
  };
}
