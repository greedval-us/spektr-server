import { createHmac, randomUUID } from 'node:crypto';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { storedSecret } from '../config/secrets.js';
import { telegramConfig } from '../config/telegram.js';
import { loginErrorMessages } from '../resources/errors.js';
import { authorizeTelegram } from './authorize.js';

function unavailable() {
  return Object.assign(new Error('Не удалось проверить ограничения входа в PostgreSQL.'), { code: 'UNAVAILABLE' });
}

function waitError(seconds) {
  return Object.assign(new Error(loginErrorMessages.RESOURCE_EXHAUSTED), {
    code: 'RESOURCE_EXHAUSTED', retryAfterSeconds: seconds,
  });
}

export function createGuardedLogin(pool, { directory, recordError }) {
  const fallbackWaits = new Map();

  async function query(sql, params) {
    try { return await pool.query(sql, params); }
    catch { throw unavailable(); }
  }

  async function saveWait(key, seconds) {
    const { rows } = await query(`
      INSERT INTO telegram_login_guards (phone_key, next_at) VALUES ($1, clock_timestamp() + $2 * interval '1 second')
      ON CONFLICT (phone_key) DO UPDATE SET attempt_id = NULL,
        next_at = CASE WHEN telegram_login_guards.attempt_id IS NULL
          THEN greatest(telegram_login_guards.next_at, EXCLUDED.next_at) ELSE EXCLUDED.next_at END
        RETURNING next_at`, [key, seconds]);
    return rows[0].next_at.toISOString();
  }

  async function fallbackDeadline(path) {
    let deadline = fallbackWaits.get(path) ?? 0;
    try {
      const value = await readFile(path, 'utf8');
      if (!/^\d{1,15}$/.test(value)) throw unavailable();
      deadline = Math.max(deadline, Number(value));
    } catch (error) {
      if (error.code !== 'ENOENT' && deadline <= Date.now()) throw unavailable();
    }
    return deadline;
  }

  async function keepWait(path, seconds) {
    const deadline = Date.now() + seconds * 1000;
    fallbackWaits.set(path, deadline);
    const temp = join(directory, '.pending-' + randomUUID());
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

  return async function login(options) {
    const phone = typeof options.phoneNumber === 'string' ? options.phoneNumber.replace(/[()\s-]/g, '') : '';
    if (!/^\+[1-9]\d{4,14}$/.test(phone)) {
      throw Object.assign(new Error(loginErrorMessages.INVALID_ARGUMENT), { code: 'INVALID_ARGUMENT' });
    }
    const timeout = AbortSignal.timeout(telegramConfig.loginTimeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const secret = await storedSecret(directory, '.telegram-login.key').catch(() => { throw unavailable(); });
    if (!/^[\w-]{43}$/.test(secret)) throw unavailable();
    const key = createHmac('sha256', secret).update(phone).digest();
    const path = join(directory, '.login-wait-' + key.toString('hex'));
    const deadline = await fallbackDeadline(path);
    const remaining = Math.ceil((deadline - Date.now()) / 1000);
    if (remaining > 0) {
      await saveWait(key, remaining).catch(() => {});
      throw waitError(remaining);
    }
    const attempt = randomUUID();
    // A short claim spans the interactive challenge without holding a pool connection.
    // Allow the client time to destroy its transport after the login deadline.
    const leaseSeconds = Math.ceil(telegramConfig.loginTimeoutMs / 1000) + telegramConfig.loginLeaseGraceSeconds;
    const { rowCount } = await query(`
      INSERT INTO telegram_login_guards (phone_key, attempt_id, next_at)
      VALUES ($1, $2, clock_timestamp() + $3 * interval '1 second')
      ON CONFLICT (phone_key) DO UPDATE SET attempt_id = EXCLUDED.attempt_id, next_at = EXCLUDED.next_at
      WHERE telegram_login_guards.next_at <= clock_timestamp()`, [key, attempt, leaseSeconds]);
    if (!rowCount) {
      const { rows: [state] } = await query(`
        SELECT attempt_id, ceil(extract(epoch FROM next_at - clock_timestamp())) AS seconds
        FROM telegram_login_guards WHERE phone_key = $1`, [key]);
      if (state?.attempt_id === null && Number(state.seconds) > 0) throw waitError(Number(state.seconds));
      throw Object.assign(new Error('Вход для этого номера уже выполняется. Повторите попытку после его завершения.'), { code: 'ABORTED' });
    }
    let postponed = false;
    async function onWait(seconds) {
      postponed = true;
      try { return await saveWait(key, seconds); }
      catch {
        console.warn('Не удалось записать паузу входа в PostgreSQL. Сохраняем срок в каталоге сессий.');
        return keepWait(path, seconds);
      }
    }
    try {
      // Recheck under the lease in case its previous holder had to fall back to the volume.
      const latest = await fallbackDeadline(path);
      if (latest > Date.now()) {
        const seconds = Math.max(1, Math.ceil((latest - Date.now()) / 1000));
        await onWait(seconds);
        throw waitError(seconds);
      }
      if (latest) {
        fallbackWaits.delete(path);
        await unlink(path).catch(error => { if (error.code !== 'ENOENT') throw unavailable(); });
      }
      return await authorizeTelegram({ ...options, phoneNumber: phone, signal, recordError, onWait });
    } finally {
      if (!postponed) {
        await query('DELETE FROM telegram_login_guards WHERE phone_key = $1 AND attempt_id = $2', [key, attempt])
          .catch(() => console.warn('Не удалось освободить попытку входа. Резерв снимется по таймеру.'));
      }
    }
  };
}
