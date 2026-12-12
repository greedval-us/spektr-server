import { logEvent } from '../../../../shared/logger.ts';
import { randomUUID } from 'node:crypto';
import { failure } from '../../../../errors.js';
import { LoginWaitFallback } from './login-wait-fallback.js';

// A Telegram wait must survive a failed database write and a process restart.
export class LoginWaitStore {
  #pool;
  #fallback;

  constructor(pool, directory, { fallback = new LoginWaitFallback(directory) } = {}) {
    this.#pool = pool;
    this.#fallback = fallback;
  }

  async keyFor(phone) {
    return this.#fallback.keyFor(phone);
  }

  async fallbackDeadline(key) {
    return this.#fallback.deadline(key);
  }

  async keepWait(key, seconds) {
    return this.#fallback.keep(key, seconds);
  }

  async clearFallback(key) {
    await this.#fallback.clear(key);
  }

  async #query(sql, params) {
    try { return await this.#pool.query(sql, params); }
    catch { throw failure('UNAVAILABLE', 'Не удалось проверить ограничения входа в PostgreSQL.'); }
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
      .catch(() => logEvent('login.release.failed'));
  }
}
