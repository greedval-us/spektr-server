import { databaseTimeouts } from '../config/database.js';
import { failure } from '../errors.js';
import { startRun, finishRun } from './cleanup-runs.js';
import { lockSql } from './lock-keys.js';

// The account lock must survive both SQL transactions and all Telegram calls
// between them. Only the client that acquired the lock can finish this run.
export class CleanupLease {
  #client;
  #accountName;
  #id;
  #locked = false;
  #lost = false;
  #releasing;

  constructor(client, accountName) {
    this.#client = client;
    this.#accountName = accountName;
    client.on('error', this.#onLoss);
    client.on('end', this.#onLoss);
  }

  static async acquire(pool, plan) {
    const lease = new CleanupLease(await pool.connect(), plan.accountName);
    try {
      lease.#id = await lease.#transaction(async () => {
        // Bound waiting for a join that started before the operator confirmed.
        await lease.#query("SELECT set_config('lock_timeout', $1, true)", [databaseTimeouts.cleanupLockMs + 'ms']);
        await lease.#query(`SELECT pg_advisory_lock(${lockSql.account})`, [plan.accountName]);
        lease.#locked = true;
        return startRun(lease.#query, plan);
      });
      return lease;
    } catch (error) {
      await lease.release();
      if (error.code === '55P03' || error.code === '23505') throw failure('ABORTED');
      throw error;
    }
  }

  #onLoss = () => { this.#lost = true; };

  check = () => {
    if (this.#lost || this.#releasing) throw failure('UNAVAILABLE');
  };

  #query = async (...args) => {
    this.check();
    const result = await this.#client.query(...args);
    this.check();
    return result;
  };

  async #transaction(action) {
    this.check();
    try {
      await this.#query('BEGIN');
      const result = await action();
      await this.#query('COMMIT');
      return result;
    } catch (error) {
      if (!this.#lost) {
        try { await this.#query('ROLLBACK'); } catch { this.#lost = true; }
      }
      throw error;
    }
  }

  async record(peerId, result, code) {
    await this.#query(`UPDATE telegram_cleanup_dialogs SET status = $3, error_code = $4
      WHERE cleanup_id = $1 AND peer_id = $2`, [this.#id, peerId, result, code || null]);
  }

  finish(result) {
    return this.#transaction(() => finishRun(this.#query, this.#accountName, this.#id, result));
  }

  release() {
    return this.#releasing ??= this.#unlock();
  }

  async #unlock() {
    try {
      if (this.#locked && !this.#lost) {
        await this.#client.query(`SELECT pg_advisory_unlock(${lockSql.account})`, [this.#accountName]);
      }
    } catch {
      this.#lost = true;
    } finally {
      this.#client.off('error', this.#onLoss);
      this.#client.off('end', this.#onLoss);
      this.#client.release(this.#lost);
    }
  }
}
