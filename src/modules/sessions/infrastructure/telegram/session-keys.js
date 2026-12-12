// @ts-check
/** @import { SessionEntry } from '../../domain/session.ts' */
/** @import { AcquireKey, UpdateLifecycle } from './types.ts' */
import { logEvent } from '../../../../shared/logger.ts';
import { createHash } from 'node:crypto';
import { StringSession } from 'teleproto/sessions';
import { invalidSession, MonitorError } from '../../../../telegram/monitor-error.js';

/** @param {string} session */
export async function parseSession(session) {
  try {
    const saved = new StringSession(session.trim());
    await saved.load();
    const key = saved.authKey?.getKey();
    if (key?.length !== 256 || !saved.dcId || !saved.serverAddress || !saved.port) throw invalidSession();
    return { saved, keyId: createHash('sha256').update(key).digest('hex') };
  } catch {
    throw invalidSession();
  }
}

/** @param {SessionEntry} entry */
export async function releaseSessionKey(entry) {
  // Shutdown can begin while the database is still granting this lock.
  const unlock = await entry.keyLock?.catch(() => null);
  await unlock?.();
}

/** @param {AcquireKey | undefined} acquireKey @param {UpdateLifecycle['close']} close */
export function createSessionKeys(acquireKey, close) {
  /** @param {SessionEntry} entry @param {() => Promise<boolean>} [isSaved] */
  async function lockForConnection(entry, isSaved) {
    if (acquireKey) {
      entry.keyLock = acquireKey(entry.keyId, () => {
        logEvent('session.lock.lost');
        close(entry).catch(() => logEvent('session.close.failed', { accountName: entry.name }));
      });
      // Another server can claim a newly published file before this process.
      // Keep the file so that it can reconnect after the current owner exits.
      if (!await entry.keyLock) throw new MonitorError('ABORTED', 'Another server is using this Telegram key.');
    }
    if (isSaved && !await isSaved()) throw new MonitorError('ABORTED', 'The saved Telegram session changed.');
  }

  /** @template T @param {string} session @param {(check: () => void) => Promise<T>} operation */
  async function withRemovalLock(session, operation) {
    if (!acquireKey) return operation(() => {});
    let keyId;
    try {
      ({ keyId } = await parseSession(session));
    } catch (error) {
      if (!(error instanceof MonitorError) || error.code !== 'FAILED_PRECONDITION') throw error;
      // A corrupt file cannot open a transport. Serialize its concurrent removal as well.
      keyId = 'invalid:' + createHash('sha256').update(session).digest('hex');
    }
    let lost = false;
    const release = await acquireKey(keyId, () => { lost = true; });
    if (!release) throw new MonitorError('ABORTED', 'The Telegram session key is already in use.');
    try {
      return await operation(() => {
        if (lost) throw new MonitorError('ABORTED', 'Lost ownership of the Telegram session.');
      });
    } finally {
      await release();
    }
  }

  return { lockForConnection, withRemovalLock };
}
