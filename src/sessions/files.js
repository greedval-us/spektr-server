import { timingSafeEqual } from 'node:crypto';
import { lstat, readFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { removingSessionSuffix, sessionSuffix } from '../config/index.js';
import { writeNewSecret } from '../config/secrets.js';
import { failure } from '../errors.js';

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

export function sessionFiles(directory, accountName) {
  const path = join(directory, accountName + sessionSuffix);
  const marker = join(directory, accountName + removingSessionSuffix);
  return {
    exists: () => hasFile(path),
    pendingRemoval: () => hasFile(marker),
    read: removing => readSession(removing ? marker : path),
    matches: (session, removing) => matchesSession(removing ? marker : path, session),
    async save(session) {
      try {
        await writeNewSecret(path, session);
      } catch (error) {
        if (error.code === 'EEXIST') throw failure('ALREADY_EXISTS');
        throw error;
      }
    },
    discard: () => unlink(path),
    markRemoval: () => rename(path, marker),
    finishRemoval: () => unlink(marker),
  };
}
