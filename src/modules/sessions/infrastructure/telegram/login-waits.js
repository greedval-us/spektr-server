// @ts-check
import { logEvent } from '../../../../shared/logger.ts';
import { randomUUID } from 'node:crypto';
import { failure } from '../../../../errors.js';
import { LoginWaitFallback } from './login-wait-fallback.js';

// A Telegram wait must survive a failed database write and a process restart.
export class LoginWaitStore {
  #pool;
  #fallback;

  /** @param {import('pg').Pool} pool @param {string} directory @param {{fallback?: LoginWaitFallback}} [options] */
  constructor(pool, directory, { fallback = new LoginWaitFallback(directory) } = {}) {
    this.#pool = pool;
    this.#fallback = fallback;
  }

  /** @param {string} phone */
  async keyFor(phone) {
    return this.#fallback.keyFor(phone);
  }

  /** @param {Buffer} key */
  async fallbackDeadline(key) {
    return this.#fallback.deadline(key);
  }

  /** @param {Buffer} key @param {number} seconds */
  async keepWait(key, seconds) {
    return this.#fallback.keep(key, seconds);
  }

  /** @param {Buffer} key */
  async clearFallback(key) {
    await this.#fallback.clear(key);
  }

  /** @param {string} sql @param {unknown[]} params */
  async #query(sql, params) {
    try { return await this.#pool.query(sql, params); }
    catch { throw failure('UNAVAILABLE', 'Не удалось проверить ограничения входа в PostgreSQL.'); }
  }

  /** @param {Buffer} key @param {number} seconds */
  async saveWait(key, seconds) {
    /** @type {{rows: {next_at:Date}[]}} */
    const { rows } = await this.#query(`
      INSERT INTO telegram_login_guards (phone_key, next_at) VALUES ($1, clock_timestamp() + $2 * interval '1 second')
      ON CONFLICT (phone_key) DO UPDATE SET attempt_id = NULL,
        next_at = CASE WHEN telegram_login_guards.attempt_id IS NULL
          THEN greatest(telegram_login_guards.next_at, EXCLUDED.next_at) ELSE EXCLUDED.next_at END
        RETURNING next_at`, [key, seconds]);
    if (!rows[0]) throw failure('UNAVAILABLE');
    return rows[0].next_at.toISOString();
  }

  /** @param {Buffer} key @param {number} leaseSeconds */
  async claim(key, leaseSeconds) {
    const attempt = randomUUID();
    const { rowCount } = await this.#query(`
      INSERT INTO telegram_login_guards (phone_key, attempt_id, next_at)
      VALUES ($1, $2, clock_timestamp() + $3 * interval '1 second')
      ON CONFLICT (phone_key) DO UPDATE SET attempt_id = EXCLUDED.attempt_id, next_at = EXCLUDED.next_at
      WHERE telegram_login_guards.next_at <= clock_timestamp()`, [key, attempt, leaseSeconds]);
    if (!rowCount) {
      /** @type {{rows: {attempt_id:string | null, seconds:string}[]}} */
      const { rows } = await this.#query(`
        SELECT attempt_id, ceil(extract(epoch FROM next_at - clock_timestamp())) AS seconds
        FROM telegram_login_guards WHERE phone_key = $1`, [key]);
      const state = rows[0];
      return { wait: state?.attempt_id === null ? Number(state.seconds) : 0 };
    }
    return { attempt };
  }

  /** @param {Buffer} key @param {string} attempt */
  async release(key, attempt) {
    await this.#query('DELETE FROM telegram_login_guards WHERE phone_key = $1 AND attempt_id = $2', [key, attempt])
      .catch(() => logEvent('login.release.failed'));
  }
}
