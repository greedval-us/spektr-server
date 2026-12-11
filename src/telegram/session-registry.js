import { MonitorError, stoppingError } from './monitor-error.js';
import { releaseSessionKey } from './session-keys.js';

export function createSessionRegistry() {
  const entries = new Map();
  let stopping = false;
  let stopped;

  function close(entry) {
    if (entry.closing) return entry.closing;
    entry.closed.abort(stoppingError());
    entry.verified.resolve(false);
    entry.cancel.resolve();
    entry.closing = Promise.allSettled([entry.reader?.stop(), Promise.resolve().then(() => entry.client.destroy())])
      .then(async results => {
        await releaseSessionKey(entry);
        const failed = results.find(result => result.status === 'rejected');
        if (failed) throw failed.reason;
      }).finally(() => entries.delete(entry.name));
    return entry.closing;
  }

  function claimIdentity(entry, userId) {
    if (Array.from(entries.values()).some(other => !other.closing && other.userId === userId)) {
      throw new MonitorError('ALREADY_EXISTS', 'Duplicate Telegram user already connected under another account.');
    }
    entry.userId = userId;
  }

  async function open(name, keyId, createClient, activate) {
    if (stopping) throw stoppingError();
    const previous = entries.get(name) ?? Array.from(entries.values()).find(entry => entry.keyId === keyId);
    if (previous) {
      if (previous.closing || previous.client.updates.authorizationError) {
        await close(previous).catch(() => console.warn(`Failed to close Telegram account ${JSON.stringify(previous.name)}.`));
        return open(name, keyId, createClient, activate);
      }
      if (previous.name === name && previous.keyId === keyId) return previous.ready;
      throw new MonitorError('ALREADY_EXISTS', 'A different connection already uses this account name or session key.');
    }
    const client = createClient();
    const entry = { name, keyId, client, verified: Promise.withResolvers(), cancel: Promise.withResolvers(),
      closed: new AbortController() };
    entries.set(name, entry);
    entry.ready = activate(entry);
    return entry.ready;
  }

  async function shutdown(drain) {
    const current = Array.from(entries.values());
    const results = await Promise.allSettled(current.map(close));
    await Promise.allSettled(current.map(entry => entry.ready));
    await drain();
    if (results.some(result => result.status === 'rejected')) {
      throw new Error('Failed to close one or more Telegram accounts.');
    }
  }

  function stop(drain) {
    stopping = true;
    return stopped ??= shutdown(drain);
  }

  function active(entry) {
    return !stopping && entry?.userId && entries.get(entry.name) === entry &&
      !entry.closing && entry.client.connected && !entry.client.updates.authorizationError;
  }

  function connectedSessions() {
    return Array.from(entries.values()).filter(active).map(({ name, userId }) => ({ accountName: name, userId }));
  }

  async function releaseInactive(accountName) {
    if (stopping) throw stoppingError();
    const entry = entries.get(accountName);
    if (active(entry) || (entry && !entry.userId && !entry.closing)) {
      throw new MonitorError('FAILED_PRECONDITION', 'The session is connecting or connected.');
    }
    // An offline transport can reconnect by itself until its client is destroyed.
    if (entry) await close(entry);
  }

  return {
    open, claimIdentity, close, active, connectedSessions, releaseInactive, stop,
    get: name => entries.get(name),
    isStopping: () => stopping,
  };
}
