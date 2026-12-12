import { isPhoneNumber } from '../contracts/telegram.js';
import { listAccountNames } from '../config/index.js';
import { failure } from '../errors.js';
import { requireAccountName } from '../request-validation.js';
import { sessionFiles } from './files.js';
import { SessionRemoval } from './removal.js';

function sessionBusy() {
  return Object.assign(failure('FAILED_PRECONDITION'), { participationReason: 'session_busy' });
}

export function createSessionService({ directory, apiId, apiHash, authorize, connect, prepareRemoval, removeData, changeParticipation,
  withRemovalLock = (_session, operation) => operation(() => {}) }) {
  const operations = new Map();
  const removal = new SessionRemoval({ directory, prepareRemoval, withRemovalLock, removeData });

  function run(accountName, kind, perform, revision) {
    requireAccountName(accountName);
    const previous = operations.get(accountName);
    if (previous) {
      if (kind === previous.kind && kind === 'remove' && previous.revision !== revision) throw failure('ABORTED');
      if (kind === previous.kind && (kind === 'connect' || kind === 'remove')) return previous.work;
      if (kind === 'create' && previous.kind === 'create') throw failure('ALREADY_EXISTS');
      throw sessionBusy();
    }
    const files = sessionFiles(directory, accountName);
    const work = (async () => {
      const removing = await files.pendingRemoval();
      if (removing && kind !== 'remove') throw sessionBusy();
      return perform(files, removing);
    })().finally(() => operations.delete(accountName));
    operations.set(accountName, { kind, work, revision });
    return work;
  }

  function requireCredentials() {
    if (!apiId || !apiHash) throw failure('FAILED_PRECONDITION');
  }

  async function create({ accountName, phoneNumber, ask, signal }) {
    return run(accountName, 'create', async files => {
      if (!isPhoneNumber(phoneNumber)) {
        throw failure('INVALID_ARGUMENT');
      }
      requireCredentials();
      if (await files.exists()) throw failure('ALREADY_EXISTS');
      if (signal.aborted) throw failure('CANCELLED');
      const session = await authorize({ apiId, apiHash, accountName, phoneNumber, ask, signal });
      if (signal.aborted) throw failure('CANCELLED');
      await files.save(session);
      try {
        return await connectCurrent(accountName, session, files);
      } catch (error) {
        // Keep the key on transient errors so ConnectSession can retry.
        if (error.code === 'ALREADY_EXISTS') await files.discard();
        throw error;
      }
    });
  }

  function connectCurrent(name, session, files) {
    return connect({ name, session, isSaved: async () => !await files.pendingRemoval() && await files.matches(session) });
  }

  async function connectSaved({ accountName }) {
    return run(accountName, 'connect', async files => {
      const saved = await files.snapshot();
      if (!saved) throw failure('NOT_FOUND');
      requireCredentials();
      return connectCurrent(accountName, saved.session, files);
    });
  }

  async function remove({ accountName, expectedRevision }) {
    requireAccountName(accountName);
    if (!expectedRevision) throw failure('FAILED_PRECONDITION');
    if (typeof expectedRevision !== 'string' || !/^[\w-]{43}$/.test(expectedRevision)) throw failure('INVALID_ARGUMENT');
    return run(accountName, 'remove', (files, removing) =>
      removal.execute(accountName, files, removing, expectedRevision), expectedRevision);
  }

  async function recoverRemovals() {
    const names = await listAccountNames(directory, 'removing');
    for (const accountName of names) {
      try {
        const marker = await sessionFiles(directory, accountName).snapshot(true);
        if (marker) await remove({ accountName, expectedRevision: marker.revision });
      } catch {
        // Leave this marker visible for retry without blocking unrelated accounts.
        console.warn(`Не удалось завершить удаление сессии ${accountName}. Повторите удаление в клиенте.`);
      }
    }
    return names.length;
  }

  async function setParticipation(request) {
    return run(request.accountName, 'participate', () => changeParticipation(request));
  }

  return { create, connect: connectSaved, remove, recoverRemovals, setParticipation };
}
