import { listAccountNames } from '../config/index.js';
import { failure } from '../errors.js';
import { requireAccountName } from '../request-validation.js';
import { sessionFiles } from './files.js';

function sessionBusy() {
  return Object.assign(failure('FAILED_PRECONDITION'), { participationReason: 'session_busy' });
}

export function createSessionService({ directory, apiId, apiHash, authorize, connect, prepareRemoval, removeData, changeParticipation,
  withRemovalLock = (_session, operation) => operation(() => {}) }) {
  const operations = new Map();

  function run(accountName, kind, perform) {
    requireAccountName(accountName);
    const previous = operations.get(accountName);
    if (previous) {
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
    operations.set(accountName, { kind, work });
    return work;
  }

  function requireCredentials() {
    if (!apiId || !apiHash) throw failure('FAILED_PRECONDITION');
  }

  async function create({ accountName, phoneNumber, ask, signal }) {
    return run(accountName, 'create', async files => {
      if (typeof phoneNumber !== 'string' || !/^\+[1-9][0-9]{4,14}$/.test(phoneNumber)) {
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
      const session = await files.read();
      if (session === null) throw failure('NOT_FOUND');
      requireCredentials();
      return connectCurrent(accountName, session, files);
    });
  }

  async function remove({ accountName }) {
    return run(accountName, 'remove', async (files, removing) => {
      const session = await files.read(removing);
      if (session === null) throw failure('NOT_FOUND');
      await prepareRemoval(accountName);
      return withRemovalLock(session, async checkLock => {
        if (!await files.matches(session, removing) || (!removing && await files.pendingRemoval())) throw failure('ABORTED');
        checkLock();
        if (!removing) await files.markRemoval();
        const remaining = (await listAccountNames(directory)).filter(name => name !== accountName);
        checkLock();
        const counts = await removeData(accountName, remaining);
        // Preserve the marker for recovery if ownership was lost during the database commit.
        checkLock();
        await files.finishRemoval();
        return { accountName, ...counts };
      });
    });
  }

  async function recoverRemovals() {
    const names = await listAccountNames(directory, 'removing');
    for (const accountName of names) {
      try {
        await remove({ accountName });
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
