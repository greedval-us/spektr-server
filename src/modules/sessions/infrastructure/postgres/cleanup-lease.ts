import type { Pool, PoolClient, QueryResultRow } from 'pg';
import { databaseTimeouts } from '../../../../config/database.js';
import { errorCode, failure } from '../../../../errors.js';
import { startRun, finishRun, type CleanupPlan, type CleanupResult } from './cleanup-runs.ts';
import { lockSql } from '../../../../db/lock-keys.js';
import { transactionOnClient } from '../../../../db/transaction-on-client.ts';

// The account lock must survive both SQL transactions and all Telegram calls
// between them. Only the client that acquired the lock can finish this run.
export class CleanupLease {
  readonly #client: PoolClient;
  readonly #accountName: string;
  #id: string | undefined;
  #locked = false;
  #lost = false;
  #releasing: Promise<void> | undefined;

  private constructor(client: PoolClient, accountName: string) {
    this.#client = client;
    this.#accountName = accountName;
    client.on('error', this.#onLoss);
    client.on('end', this.#onLoss);
  }

  static async acquire(pool: Pool, plan: CleanupPlan) {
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
      const code = errorCode(error);
      if (code === '55P03' || code === '23505') throw failure('ABORTED');
      throw error;
    }
  }

  #onLoss = () => { this.#lost = true; };

  check = () => {
    if (this.#lost || this.#releasing) throw failure('UNAVAILABLE');
  };

  #query = async <Row extends QueryResultRow>(sql: string, values?: unknown[]) => {
    this.check();
    const result = await this.#client.query<Row>(sql, values);
    this.check();
    return result;
  };

  async #transaction<T>(action: () => Promise<T>) {
    this.check();
    return transactionOnClient({ query: this.#query, discard: this.#onLoss }, action);
  }

  get #runId() {
    if (!this.#id) throw failure('UNAVAILABLE');
    return this.#id;
  }

  async record(peerId: string, result: string, code?: string) {
    await this.#query(`UPDATE telegram_cleanup_dialogs SET status = $3, error_code = $4
      WHERE cleanup_id = $1 AND peer_id = $2`, [this.#runId, peerId, result, code || null]);
  }

  finish(result: CleanupResult) {
    return this.#transaction(() => finishRun(this.#query, this.#accountName, this.#runId, result));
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
