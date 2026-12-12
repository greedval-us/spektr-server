import { createHmac, randomUUID } from 'node:crypto';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { storedSecret } from '../config/secrets.js';

function unavailable() {
  return Object.assign(new Error('Не удалось проверить ограничения входа в PostgreSQL.'), { code: 'UNAVAILABLE' });
}

// A Telegram wait must survive a failed database write and a process restart.
export class LoginWaitStore {
  #pool;
  #directory;
  #fallbackWaits = new Map();

  constructor(pool, directory) {
    this.#pool = pool;
    this.#directory = directory;
  }

  async keyFor(phone) {
    const secret = await storedSecret(this.#directory, '.telegram-login.key').catch(() => { throw unavailable(); });
    if (!/^[\w-]{43}$/.test(secret)) throw unavailable();
    return createHmac('sha256', secret).update(phone).digest();
  }

  #path(key) {
    return join(this.#directory, '.login-wait-' + key.toString('hex'));
  }

  async #query(sql, params) {
    try { return await this.#pool.query(sql, params); }
    catch { throw unavailable(); }
  }

  async saveWait(key, seconds) {
    const { rows } = await this.#query(`
      INSERT INTO telegram_login_guards (phone_key, next_at) VALUES ($1, clock_timestamp() + $2 * interval '1 second')
      ON CONFLICT (phone_key) DO UPDATE SET attempt_id = NULL,
        next_at = CASE WHEN telegram_login_guards.attempt_id IS NULL
          THEN greatest(telegram_login_guards.next_at, EXCLUDED.next_at) ELSE EXCLUDED.next_at END
        RETURNING next_at`, [key, seconds]);
    return rows[0].next_at.toISOString();
  }

  async fallbackDeadline(key) {
    const path = this.#path(key);
    let deadline = this.#fallbackWaits.get(path) ?? 0;
    try {
      const value = await readFile(path, 'utf8');
      if (!/^\d{1,15}$/.test(value)) throw unavailable();
      deadline = Math.max(deadline, Number(value));
    } catch (error) {
      if (error.code !== 'ENOENT' && deadline <= Date.now()) throw unavailable();
    }
    return deadline;
  }

  async keepWait(key, seconds) {
    const path = this.#path(key);
    const deadline = Date.now() + seconds * 1000;
    this.#fallbackWaits.set(path, deadline);
    const temp = join(this.#directory, '.pending-' + randomUUID());
    try {
      await writeFile(temp, String(deadline), { flag: 'wx', mode: 0o600 });
      await rename(temp, path);
    } catch {
      console.warn('Не удалось записать резервный срок ожидания. Пауза сохранена в памяти.');
    } finally {
      await unlink(temp).catch(() => {});
    }
    return new Date(deadline).toISOString();
  }

  async clearFallback(key) {
    const path = this.#path(key);
    this.#fallbackWaits.delete(path);
    await unlink(path).catch(error => { if (error.code !== 'ENOENT') throw unavailable(); });
  }

  async claim(key, leaseSeconds) {
    const attempt = randomUUID();
    const { rowCount } = await this.#query(`
      INSERT INTO telegram_login_guards (phone_key, attempt_id, next_at)
      VALUES ($1, $2, clock_timestamp() + $3 * interval '1 second')
      ON CONFLICT (phone_key) DO UPDATE SET attempt_id = EXCLUDED.attempt_id, next_at = EXCLUDED.next_at
      WHERE telegram_login_guards.next_at <= clock_timestamp()`, [key, attempt, leaseSeconds]);
    if (!rowCount) {
      const { rows: [state] } = await this.#query(`
        SELECT attempt_id, ceil(extract(epoch FROM next_at - clock_timestamp())) AS seconds
        FROM telegram_login_guards WHERE phone_key = $1`, [key]);
      return { wait: state?.attempt_id === null ? Number(state.seconds) : 0 };
    }
    return { attempt };
  }

  async release(key, attempt) {
    await this.#query('DELETE FROM telegram_login_guards WHERE phone_key = $1 AND attempt_id = $2', [key, attempt])
      .catch(() => console.warn('Не удалось освободить попытку входа. Резерв снимется по таймеру.'));
  }
}
