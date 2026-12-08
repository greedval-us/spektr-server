import { access, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { validateAccountName } from '../config/index.js';
import { writeNewSecret } from '../config/secrets.js';

function failure(code) {
  return Object.assign(new Error(code), { code });
}

export function createSessionService({ directory, apiId, apiHash, authorize, connect }) {
  const creating = new Set();

  function pathFor(name) {
    try {
      validateAccountName(name);
    } catch {
      throw failure('INVALID_ARGUMENT');
    }
    return join(directory, name + '.session');
  }

  function requireCredentials() {
    if (!apiId || !apiHash) throw failure('FAILED_PRECONDITION');
  }

  return {
    async create({ accountName, phoneNumber, ask, signal }) {
      const path = pathFor(accountName);
      if (typeof phoneNumber !== 'string' || !/^\+[1-9][0-9]{4,14}$/.test(phoneNumber)) {
        throw failure('INVALID_ARGUMENT');
      }
      requireCredentials();
      if (creating.has(accountName)) throw failure('ALREADY_EXISTS');
      creating.add(accountName);
      try {
        try {
          await access(path);
          throw failure('ALREADY_EXISTS');
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        if (signal.aborted) throw failure('CANCELLED');
        const session = await authorize({ apiId, apiHash, phoneNumber, ask, signal });
        if (signal.aborted) throw failure('CANCELLED');
        try {
          await writeNewSecret(path, session);
        } catch (error) {
          if (error.code === 'EEXIST') throw failure('ALREADY_EXISTS');
          throw error;
        }
        try {
          return await connect({ name: accountName, session });
        } catch (error) {
          // A second alias for the same user must not compete on the next restart.
          // For transient errors keep the authorized key so ConnectSession can retry.
          if (error.code === 'ALREADY_EXISTS') await unlink(path);
          throw error;
        }
      } finally {
        creating.delete(accountName);
      }
    },

    async connect({ accountName }) {
      const path = pathFor(accountName);
      let session;
      try {
        session = (await readFile(path, 'utf8')).trim();
      } catch (error) {
        if (error.code === 'ENOENT') throw failure('NOT_FOUND');
        throw error;
      }
      requireCredentials();
      return connect({ name: accountName, session });
    },
  };
}
