// @ts-check
import { logEvent } from '../../../../shared/logger.ts';
import { createHmac, randomUUID } from 'node:crypto';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { storedSecret } from '../../../../config/secrets.js';
import { hasFileError } from '../../../../config/file-errors.ts';
import { failure } from '../../../../errors.js';

function unavailable() {
  return failure('UNAVAILABLE', 'Не удалось проверить локальные ограничения входа.');
}

// Only opaque keys and deadlines are persisted. A disk failure must leave
// the active wait in memory until the login guard can retry the write.
export class LoginWaitFallback {
  #directory;
  /** @type {Map<string, number>} */
  #deadlines = new Map();
  /** @type {Map<string, Promise<unknown>>} */
  #pending = new Map();

  /** @param {string} directory */
  constructor(directory) {
    this.#directory = directory;
  }

  /** @param {string} phone */
  async keyFor(phone) {
    const secret = await storedSecret(this.#directory, '.telegram-login.key').catch(() => { throw unavailable(); });
    if (!/^[\w-]{43}$/.test(secret)) throw unavailable();
    return createHmac('sha256', secret).update(phone).digest();
  }

  /** @param {Buffer} key */
  #path(key) {
    return join(this.#directory, '.login-wait-' + key.toString('hex'));
  }

  // A late rename must not overwrite a newer wait for the same phone.
  /** @template T @param {string} path @param {() => Promise<T>} action @returns {Promise<T>} */
  #update(path, action) {
    const previous = this.#pending.get(path) ?? Promise.resolve();
    const work = previous.then(action, action).finally(() => {
      if (this.#pending.get(path) === work) this.#pending.delete(path);
    });
    this.#pending.set(path, work);
    return work;
  }

  /** @param {Buffer} key */
  async deadline(key) {
    const path = this.#path(key);
    await this.#pending.get(path);
    return this.#read(path);
  }

  /** @param {string} path */
  async #read(path) {
    let deadline = this.#deadlines.get(path) ?? 0;
    try {
      const value = await readFile(path, 'utf8');
      if (!/^\d{1,15}$/.test(value)) throw unavailable();
      deadline = Math.max(deadline, Number(value));
    } catch (error) {
      if (!hasFileError(error, 'ENOENT') && deadline <= Date.now()) throw unavailable();
    }
    return deadline;
  }

  /** @param {Buffer} key @param {number} seconds */
  keep(key, seconds) {
    const path = this.#path(key);
    const until = Date.now() + seconds * 1000;
    return this.#update(path, async () => {
      this.#deadlines.set(path, Math.max(this.#deadlines.get(path) ?? 0, until));
      const deadline = await this.#read(path);
      this.#deadlines.set(path, deadline);
      const temp = join(this.#directory, '.pending-' + randomUUID());
      try {
        await writeFile(temp, String(deadline), { flag: 'wx', mode: 0o600 });
        await rename(temp, path);
      } catch {
        logEvent('login.wait.backup.failed');
      } finally {
        await unlink(temp).catch(() => {});
      }
      return new Date(deadline).toISOString();
    });
  }

  /** @param {Buffer} key */
  clear(key) {
    const path = this.#path(key);
    return this.#update(path, async () => {
      await unlink(path).catch(error => { if (!hasFileError(error, 'ENOENT')) throw unavailable(); });
      this.#deadlines.delete(path);
    });
  }
}
