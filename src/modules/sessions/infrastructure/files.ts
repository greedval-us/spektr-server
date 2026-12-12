import { setImmediate } from 'node:timers/promises';
import type { SessionFiles, SessionStatus } from '../ports/accounts.ts';
import type { SessionIdentity } from '../domain/session.ts';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { lstat, readFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { telegramConfig } from '../../../config/telegram.js';
import { listSessionFiles, removingSessionSuffix, sessionSuffix } from '../../../config/index.js';
import { writeNewSecret } from '../../../config/secrets.js';
import { failure } from '../../../errors.js';

type Revision = { stamp: string; revision: string };
type Snapshot = Revision & { session: string };
type SessionInfo = SessionStatus & { joinedCount?: number; revision?: string };
type ListInfo = (names: string[], active: SessionIdentity[]) => Promise<SessionInfo[]>;

async function fileInfo(path: string) {
  try {
    const info = await lstat(path, { bigint: true });
    if (!info.isFile()) throw failure('FAILED_PRECONDITION');
    return info;
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
}

function snapshot(path: string, accountName: string): Promise<Snapshot | null>;
function snapshot(path: string, accountName: string, previous: Revision | undefined): Promise<Revision | null>;
async function snapshot(path: string, accountName: string, previous?: Revision): Promise<Revision | Snapshot | null> {
  try {
    const info = await fileInfo(path);
    if (!info) return null;
    const stamp = [info.ino, info.birthtimeNs, info.mtimeNs, info.ctimeNs, info.size].join('/');
    if (previous?.stamp === stamp) return previous;
    const session = (await readFile(path, 'utf8')).trim();
    // Bind the token to this publication, even if the same key is reinstalled.
    // Renaming to the recovery marker preserves the file and its revision.
    const revision = createHmac('sha256', session)
      .update([accountName, info.ino, info.birthtimeNs, info.mtimeNs].join('/'))
      .digest('base64url');
    return { session, revision, stamp };
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
}

// ListSessions polls frequently. Keep only opaque revisions of offline files,
// never credentials. A deletion always reads the file again without this cache.
export class SessionCatalog {
  readonly #directory: string;
  readonly #listInfo: ListInfo;
  readonly #scanConcurrency: number;
  readonly #pending = new Map<string, Promise<{ sessions: SessionInfo[] }>>();
  #offline = new Map<string, Revision>();

  constructor(directory: string, listInfo: ListInfo, scanConcurrency: number = telegramConfig.maxConcurrentSessionReads) {
    this.#directory = directory;
    this.#listInfo = listInfo;
    this.#scanConcurrency = scanConcurrency;
  }

  list(online: SessionIdentity[]) {
    // Coalesce simultaneous polls, never a read already observing the filesystem
    // or the database. A mutation followed by another list must see a fresh snapshot.
    const key = JSON.stringify(online.map(({ accountName, userId }) => [accountName, userId]).sort());
    const existing = this.#pending.get(key);
    if (existing) return existing;
    const work = setImmediate().then(() => {
      this.#pending.delete(key);
      return this.#read(online);
    });
    this.#pending.set(key, work);
    return work;
  }

  async #read(online: SessionIdentity[]) {
    const { saved, removing } = await listSessionFiles(this.#directory);
    const names = [...new Set([...saved, ...removing])];
    const connected = new Set(online.map(item => item.accountName));
    const next = new Map<string, Revision>();
    const previous = this.#offline;
    const remaining = names.values();
    const scan = async () => {
      for (const name of remaining) {
        if (connected.has(name)) continue;
        const pending = removing.has(name);
        const read = (suffix: string) => snapshot(join(this.#directory, name + suffix), name, previous.get(name));
        // A rename between readdir and lstat can move the session to the other path.
        const file = await read(pending ? removingSessionSuffix : sessionSuffix)
          ?? await read(pending ? sessionSuffix : removingSessionSuffix);
        if (file) next.set(name, { stamp: file.stamp, revision: file.revision });
      }
    };
    const workers = Math.min(names.length, this.#scanConcurrency);
    await Promise.all(Array.from({ length: workers }, scan));
    this.#offline = next;
    const existing = names.filter(name => connected.has(name) || next.has(name));
    const rows = await this.#listInfo(existing, online);
    return { sessions: rows.map(row => {
      if (row.connected) return row;
      const saved = next.get(row.accountName);
      if (!saved) throw failure('ABORTED');
      return { ...row, revision: saved.revision };
    }) };
  }
}

export function sessionFiles(directory: string, accountName: string): SessionFiles {
  const path = join(directory, accountName + sessionSuffix);
  const marker = join(directory, accountName + removingSessionSuffix);
  const read = (removing = false) => snapshot(removing ? marker : path, accountName);
  return {
    exists: async () => Boolean(await fileInfo(path)),
    pendingRemoval: async () => Boolean(await fileInfo(marker)),
    snapshot: read,
    async matches(session) {
      const current = await read(false);
      if (!current) return false;
      const left = Buffer.from(current.session), right = Buffer.from(session);
      return left.length === right.length && timingSafeEqual(left, right);
    },
    async save(session) {
      try {
        await writeNewSecret(path, session);
      } catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST') throw failure('ALREADY_EXISTS');
        throw error;
      }
    },
    discard: () => unlink(path),
    markRemoval: () => rename(path, marker),
    finishRemoval: () => unlink(marker),
  };
}
