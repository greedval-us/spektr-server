import { logEvent } from '../../../shared/logger.ts';
import { MonitorError, stoppingError } from '../../../telegram/monitor-error.js';
import { releaseSessionKey } from './telegram/session-keys.js';
import { SessionEntry, type SessionIdentity, type SessionTransport } from '../domain/session.ts';

type Drain = () => Promise<unknown>;
type Activate = (entry: SessionEntry) => Promise<SessionIdentity>;

class SessionRegistry {
  readonly #names = new Map<string, SessionEntry>();
  readonly #keys = new Map<string, SessionEntry>();
  readonly #users = new Map<string, SessionEntry>();
  #stopping = false;
  #stopped?: Promise<void>;

  get = (name: string) => this.#names.get(name);
  isStopping = () => this.#stopping;

  async open(name: string, keyId: string, createClient: () => SessionTransport, activate: Activate): Promise<SessionIdentity> {
    while (!this.#stopping) {
      const previous = this.#names.get(name) ?? this.#keys.get(keyId);
      if (!previous) {
        const entry = new SessionEntry(name, keyId, createClient());
        this.#names.set(name, entry);
        this.#keys.set(keyId, entry);
        this.#activate(entry, activate).then(entry.ready.resolve, entry.ready.reject);
        return entry.ready.promise;
      }
      if (previous.closing || previous.client.updates.authorizationError) {
        await this.#closeQuietly(previous);
        continue;
      }
      if (previous.name !== name || previous.keyId !== keyId) {
        throw new MonitorError('ALREADY_EXISTS', 'A different connection already uses this account name or session key.');
      }
      // Share in-flight activation, but never mistake its cached identity for a live connection.
      const identity = await previous.ready.promise;
      if (!this.active(previous)) throw new MonitorError('UNAVAILABLE', 'The Telegram account is offline.');
      return identity;
    }
    throw stoppingError();
  }

  async #activate(entry: SessionEntry, activate: Activate) {
    try {
      return await activate(entry);
    } catch (error) {
      await this.#closeQuietly(entry);
      throw error;
    }
  }

  claimIdentity(entry: SessionEntry, userId: string) {
    if (this.#stopping || entry.closing) throw stoppingError();
    if (this.#users.has(userId)) {
      throw new MonitorError('ALREADY_EXISTS', 'Duplicate Telegram user already connected under another account.');
    }
    entry.identify(userId);
    this.#users.set(userId, entry);
  }

  active = (entry?: SessionEntry): entry is SessionEntry & { userId: string } =>
    !this.#stopping && entry?.phase === 'active' && this.get(entry.name) === entry &&
    Boolean(entry.client.connected) && !entry.client.updates.authorizationError;

  connectedSessions = (): SessionIdentity[] => Array.from(this.#names.values()).filter(this.active)
    .map(({ name, userId }) => ({ accountName: name, userId }));

  releaseInactive = async (accountName: string) => {
    if (this.#stopping) throw stoppingError();
    const entry = this.get(accountName);
    if (this.active(entry) || entry?.phase === 'connecting') {
      throw new MonitorError('FAILED_PRECONDITION', 'The session is connecting or connected.');
    }
    // An offline transport can reconnect by itself until its client is destroyed.
    if (entry) await this.close(entry);
  };

  close = (entry: SessionEntry): Promise<void> => {
    if (entry.closing) return entry.closing;
    if (entry.userId) this.#users.delete(entry.userId);
    return entry.close(stoppingError(), async () => {
      try {
        const results = await Promise.allSettled([
          Promise.resolve().then(() => entry.reader?.stop()),
          Promise.resolve().then(() => entry.client.destroy()),
        ]);
        await releaseSessionKey(entry);
        const failed = results.find(result => result.status === 'rejected');
        if (failed) throw failed.reason;
      } finally {
        this.#names.delete(entry.name);
        this.#keys.delete(entry.keyId);
      }
    });
  };

  async #closeQuietly(entry: SessionEntry) {
    await this.close(entry).catch(() => logEvent('session.close.failed', { accountName: entry.name }));
  }

  stop(drain: Drain) {
    this.#stopping = true;
    return this.#stopped ??= this.#shutdown(drain);
  }

  async #shutdown(drain: Drain) {
    const current = Array.from(this.#names.values());
    const results = await Promise.allSettled(current.map(this.close));
    await Promise.allSettled(current.map(entry => entry.ready.promise));
    await drain();
    if (results.some(result => result.status === 'rejected')) {
      throw new Error('Failed to close one or more Telegram accounts.');
    }
  }
}

export function createSessionRegistry() {
  return new SessionRegistry();
}
