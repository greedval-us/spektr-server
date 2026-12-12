import { logEvent } from '../../../shared/logger.ts';
import { isPhoneNumber } from '../../../contracts/telegram.js';
import type { Credentials, LoginRequest, Participation, SessionFiles, SessionPorts } from '../ports/accounts.ts';
import { failure } from '../../../errors.js';
import { requireAccountName } from '../../../request-validation.js';
import { SessionRemoval } from './removal.ts';
import { SessionOperations } from './operations.ts';

export function createSessionCommands({ storage, apiId, apiHash, authorize, connect, prepareRemoval, removeData, changeParticipation,
  withRemovalLock = (_session, operation) => operation(() => {}) }: SessionPorts & Partial<Credentials>) {
  const operations = new SessionOperations(storage.filesFor);
  const removal = new SessionRemoval({ listNames: storage.listNames, prepareRemoval, withRemovalLock, removeData });

  function requireCredentials() {
    if (!apiId || !apiHash) throw failure('FAILED_PRECONDITION');
    return { apiId, apiHash };
  }

  async function create({ accountName, phoneNumber, ask, signal }: LoginRequest) {
    return operations.run(accountName, 'create', async files => {
      if (!isPhoneNumber(phoneNumber)) {
        throw failure('INVALID_ARGUMENT');
      }
      const credentials = requireCredentials();
      if (await files.exists()) throw failure('ALREADY_EXISTS');
      if (signal.aborted) throw failure('CANCELLED');
      const session = await authorize({ ...credentials, accountName, phoneNumber, ask, signal });
      if (signal.aborted) throw failure('CANCELLED');
      await files.save(session);
      try {
        return await connectCurrent(accountName, session, files);
      } catch (error) {
        // Keep the key on transient errors so ConnectSession can retry.
        if (error && typeof error === 'object' && 'code' in error && error.code === 'ALREADY_EXISTS') await files.discard();
        throw error;
      }
    });
  }

  function connectCurrent(name: string, session: string, files: SessionFiles) {
    return connect({ name, session, isSaved: async () => !await files.pendingRemoval() && await files.matches(session) });
  }

  async function connectSaved({ accountName }: { accountName: string }) {
    return operations.run(accountName, 'connect', async files => {
      const saved = await files.snapshot();
      if (!saved) throw failure('NOT_FOUND');
      requireCredentials();
      return connectCurrent(accountName, saved.session, files);
    });
  }

  async function remove({ accountName, expectedRevision }: { accountName: string; expectedRevision: string }) {
    requireAccountName(accountName);
    if (!expectedRevision) throw failure('FAILED_PRECONDITION');
    if (typeof expectedRevision !== 'string' || !/^[\w-]{43}$/.test(expectedRevision)) throw failure('INVALID_ARGUMENT');
    return operations.run(accountName, 'remove', (files, removing) =>
      removal.execute(accountName, files, removing, expectedRevision), expectedRevision);
  }

  async function recoverRemovals() {
    const names = await storage.listNames('removing');
    for (const accountName of names) {
      try {
        const marker = await storage.filesFor(accountName).snapshot(true);
        if (marker) await remove({ accountName, expectedRevision: marker.revision });
      } catch {
        // Leave this marker visible for retry without blocking unrelated accounts.
        logEvent('session.removal.failed', { accountName });
      }
    }
    return names.length;
  }

  async function setParticipation(request: Participation) {
    return operations.run(request.accountName, 'participate', () => changeParticipation(request));
  }

  return { create, connect: connectSaved, remove, recoverRemovals, setParticipation };
}
