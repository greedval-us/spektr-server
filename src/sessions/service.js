import { timingSafeEqual } from 'node:crypto';
import { lstat, readFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { listAccountNames, removingSessionSuffix, sessionSuffix, validateAccountName } from '../config/index.js';
import { writeNewSecret } from '../config/secrets.js';

function failure(code, participationReason) {
  return Object.assign(new Error(code), { code, participationReason });
}

async function hasFile(path) {
  try {
    if (!(await lstat(path)).isFile()) throw failure('FAILED_PRECONDITION');
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function readSession(path) {
  try {
    if (!await hasFile(path)) return null;
    return (await readFile(path, 'utf8')).trim();
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function matchesSession(path, session) {
  const current = await readSession(path);
  if (current === null) return false;
  const left = Buffer.from(current), right = Buffer.from(session);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function createSessionService({ directory, apiId, apiHash, authorize, connect, prepareRemoval, removeData, changeParticipation,
  withRemovalLock = (_session, operation) => operation(() => {}) }) {
  const operations = new Map();

  function run(accountName, kind, perform) {
    try { validateAccountName(accountName); } catch { throw failure('INVALID_ARGUMENT'); }
    const previous = operations.get(accountName);
    if (previous) {
      if (kind === previous.kind && (kind === 'connect' || kind === 'remove')) return previous.work;
      if (kind === 'create' && previous.kind === 'create') throw failure('ALREADY_EXISTS');
      throw failure('FAILED_PRECONDITION', 'session_busy');
    }
    const path = join(directory, accountName + sessionSuffix);
    const marker = join(directory, accountName + removingSessionSuffix);
    const work = (async () => {
      const removing = await hasFile(marker);
      if (removing && kind !== 'remove') throw failure('FAILED_PRECONDITION', 'session_busy');
      return perform(path, marker, removing);
    })().finally(() => operations.delete(accountName));
    operations.set(accountName, { kind, work });
    return work;
  }

  function requireCredentials() {
    if (!apiId || !apiHash) throw failure('FAILED_PRECONDITION');
  }

  async function create({ accountName, phoneNumber, ask, signal }) {
    return run(accountName, 'create', async (path, marker) => {
      if (typeof phoneNumber !== 'string' || !/^\+[1-9][0-9]{4,14}$/.test(phoneNumber)) {
        throw failure('INVALID_ARGUMENT');
      }
      requireCredentials();
      if (await hasFile(path)) throw failure('ALREADY_EXISTS');
      if (signal.aborted) throw failure('CANCELLED');
      const session = await authorize({ apiId, apiHash, accountName, phoneNumber, ask, signal });
      if (signal.aborted) throw failure('CANCELLED');
      try {
        await writeNewSecret(path, session);
      } catch (error) {
        if (error.code === 'EEXIST') throw failure('ALREADY_EXISTS');
        throw error;
      }
      try {
        return await connectCurrent(accountName, session, path, marker);
      } catch (error) {
        // Keep the key on transient errors so ConnectSession can retry.
        if (error.code === 'ALREADY_EXISTS') await unlink(path);
        throw error;
      }
    });
  }

  function connectCurrent(name, session, path, marker) {
    return connect({ name, session, isSaved: async () => !await hasFile(marker) && await matchesSession(path, session) });
  }

  async function connectSaved({ accountName }) {
    return run(accountName, 'connect', async (path, marker) => {
      const session = await readSession(path);
      if (session === null) throw failure('NOT_FOUND');
      requireCredentials();
      return connectCurrent(accountName, session, path, marker);
    });
  }

  async function remove({ accountName }) {
    return run(accountName, 'remove', async (path, marker, removing) => {
      const source = removing ? marker : path;
      const session = await readSession(source);
      if (session === null) throw failure('NOT_FOUND');
      await prepareRemoval(accountName);
      return withRemovalLock(session, async checkLock => {
        if (!await matchesSession(source, session) || (!removing && await hasFile(marker))) throw failure('ABORTED');
        checkLock();
        if (!removing) await rename(path, marker);
        const remaining = (await listAccountNames(directory)).filter(name => name !== accountName);
        checkLock();
        const counts = await removeData(accountName, remaining);
        // Preserve the marker for recovery if ownership was lost during the database commit.
        checkLock();
        await unlink(marker);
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
