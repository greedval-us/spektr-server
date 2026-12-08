import { createHash } from 'node:crypto';
import { Api, Logger, TelegramClient, utils } from 'teleproto';
import { NewMessage } from 'teleproto/events';
import { StringSession } from 'teleproto/sessions';

export function normalizeMessage(account, message) {
  if (!(message instanceof Api.Message)) return null;
  const { peerId, fromId } = message;
  if (!(peerId instanceof Api.PeerChat || peerId instanceof Api.PeerChannel)) return null;

  const userId = fromId instanceof Api.PeerUser ? fromId.userId : null;
  return {
    account,
    chatId: utils.getPeerId(peerId),
    messageId: String(message.id),
    senderId: userId > 0n ? String(userId) : null,
    text: message.message ?? '',
    sentAt: new Date(message.date * 1000),
  };
}

class MonitorError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function stoppingError() {
  return new MonitorError('UNAVAILABLE', 'The Telegram monitor is stopping.');
}

function invalidSession() {
  return new MonitorError('FAILED_PRECONDITION', 'A valid authorized personal Telegram session is required.');
}

const authorizationErrors = new Set([
  'AUTH_KEY_INVALID', 'AUTH_KEY_UNREGISTERED', 'AUTH_KEY_DUPLICATED',
  'SESSION_EXPIRED', 'SESSION_REVOKED', 'USER_DEACTIVATED', 'USER_DEACTIVATED_BAN',
]);

async function parseSession(session) {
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

export function createTelegramMonitor({ apiId, apiHash, onMessage }) {
  const entries = new Map();
  const pending = new Set();
  let stopping = false;
  let stopped;

  async function receive(entry, { message }) {
    if (stopping || entry.closing) return;
    let work;
    try {
      const normalized = normalizeMessage(entry.name, message);
      if (!normalized) return;
      work = entry.verified.promise.then(accepted => {
        if (accepted) return onMessage(normalized);
      });
      pending.add(work);
      await work;
    } catch {
      console.error(`Telegram message processing failed for account ${JSON.stringify(entry.name)}.`);
    } finally {
      pending.delete(work);
    }
  }

  function close(entry) {
    if (entry.closing) return entry.closing;
    entry.verified.resolve(false);
    entry.cancel.resolve();
    entry.closing = Promise.resolve().then(() => entry.client.destroy()).finally(() => {
      entries.delete(entry.name);
    });
    return entry.closing;
  }

  async function identify(entry) {
    try {
      await entry.client.connect();
      if (stopping || entry.closing) throw stoppingError();
      return await entry.client.getMe();
    } catch (error) {
      if (error?.code === 401 || authorizationErrors.has(error?.errorMessage)) throw invalidSession();
      throw new MonitorError('UNAVAILABLE', 'Could not reach Telegram to verify this account.');
    }
  }

  async function activate(entry) {
    const { client, name } = entry;
    const label = JSON.stringify(name);
    client.onError = async () => {
      if (!entry.userId || stopping || entry.closing) return;
      if (client.updates.authorizationError) {
        console.warn(`Telegram account ${label} lost authorization. Refresh its saved session.`);
        await close(entry).catch(() => console.warn(`Failed to close Telegram account ${label}.`));
      } else {
        console.warn(`Telegram client error for account ${label}.`);
      }
    };
    try {
      client.addEventHandler(event => receive(entry, event), new NewMessage({}));
      const self = await Promise.race([identify(entry), entry.cancel.promise]);
      if (stopping) throw stoppingError();
      if (!(self instanceof Api.User) || self.bot || !(self.id > 0n) || client.updates.authorizationError) throw invalidSession();
      const userId = String(self.id);
      if (Array.from(entries.values()).some(other => !other.closing && other.userId === userId)) {
        throw new MonitorError('ALREADY_EXISTS', 'Duplicate Telegram user already connected under another account.');
      }
      entry.userId = userId;
      entry.verified.resolve(true);
      console.info(`Telegram account ${label} connected.`);
      return Object.freeze({ accountName: name, userId });
    } catch (error) {
      await close(entry).catch(() => console.warn(`Failed to close Telegram account ${label}.`));
      if (error instanceof MonitorError) throw error;
      throw new MonitorError('UNAVAILABLE', 'Could not activate the Telegram account.');
    }
  }

  async function connect({ name, session }) {
    if (stopping) throw stoppingError();
    if (!apiId || !apiHash) throw new MonitorError('FAILED_PRECONDITION', 'Telegram API credentials are missing.');
    const { saved, keyId } = await parseSession(session);
    if (stopping) throw stoppingError();

    const previous = entries.get(name) ?? Array.from(entries.values()).find(entry => entry.keyId === keyId);
    if (previous) {
      if (previous.closing || previous.client.updates.authorizationError) {
        await close(previous).catch(() => console.warn(`Failed to close Telegram account ${JSON.stringify(previous.name)}.`));
        return connect({ name, session });
      }
      if (previous.name === name && previous.keyId === keyId) return previous.ready;
      throw new MonitorError('ALREADY_EXISTS', 'A different connection already uses this account name or session key.');
    }
    const client = new TelegramClient(saved, apiId, apiHash, { baseLogger: new Logger('none'), connectionRetries: 3 });
    const entry = { name, keyId, client, verified: Promise.withResolvers(), cancel: Promise.withResolvers() };
    entries.set(name, entry);
    entry.ready = activate(entry);
    return entry.ready;
  }

  async function shutdown() {
    const current = Array.from(entries.values());
    const results = await Promise.allSettled(current.map(close));
    await Promise.allSettled(current.map(entry => entry.ready));
    await Promise.allSettled(pending);
    if (results.some(result => result.status === 'rejected')) {
      throw new Error('Failed to close one or more Telegram accounts.');
    }
  }

  function stop() {
    stopping = true;
    return stopped ??= shutdown();
  }
  return { connect, stop };
}

/** Keep successful accounts online when another saved session fails at startup. */
export async function startTelegram({ accounts, ...options }) {
  const monitor = createTelegramMonitor(options);
  const results = await Promise.allSettled(accounts.map(account => monitor.connect(account)));
  results.forEach((result, index) => {
    if (result.status === 'rejected') {
      console.warn(`Telegram account ${JSON.stringify(accounts[index].name)} skipped. ${result.reason.message}`);
    }
  });
  if (accounts.length && results.every(result => result.status === 'rejected')) {
    await monitor.stop();
    throw new Error('No Telegram account connected. Check account sessions and connectivity.');
  }
  return monitor.stop;
}
