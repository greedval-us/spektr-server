import { logEvent } from '../../shared/logger.ts';
import type { Pool } from 'pg';

export class WorkspaceRetention {
  #pool: Pool;
  #days: number;
  #timer?: NodeJS.Timeout;
  #pending: Promise<void> = Promise.resolve();

  constructor(pool: Pool, days: number) {
    this.#pool = pool;
    this.#days = days;
  }

  async prune() {
    if (!this.#days) return;
    for (const table of ['workspace_alerts', 'workspace_audit']) {
      await this.#pool.query(`DELETE FROM ${table} WHERE id IN (
        SELECT id FROM ${table} WHERE created_at < now()-make_interval(days => $1)
        ORDER BY created_at,id LIMIT 5000 FOR UPDATE SKIP LOCKED)`, [this.#days]);
    }
  }

  start() {
    if (!this.#days || this.#timer) return;
    const tick = () => {
      this.#pending = this.#pending.then(() => this.prune()).catch(() => { logEvent('workspace.retention.failed'); });
    };
    this.#timer = setInterval(tick, 300_000);
    tick();
  }

  stop() {
    clearInterval(this.#timer);
    return this.#pending;
  }
}
