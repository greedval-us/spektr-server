import { logEvent } from '../../shared/logger.ts';
import type { Pool } from 'pg';

export class WorkspaceRetention {
  #pool: Pool;
  #days: number;
  #timer?: NodeJS.Timeout;
  #pending: Promise<void> | undefined;

  constructor(pool: Pool, days: number) {
    this.#pool = pool;
    this.#days = days;
  }

  async prune() {
    if (!this.#days) return;
    for (const table of ['workspace_alerts', 'workspace_audit']) {
      // Bound each pass so a large backlog cannot monopolize the pool.
      for (let batch = 0; batch < 10; batch++) {
        const result = await this.#pool.query(`DELETE FROM ${table} WHERE id IN (
          SELECT id FROM ${table} WHERE created_at < now()-make_interval(days => $1)
          ORDER BY created_at,id LIMIT 5000 FOR UPDATE SKIP LOCKED)`, [this.#days]);
        if (result.rowCount !== 5000) break;
      }
    }
  }

  start() {
    if (!this.#days || this.#timer) return;
    const tick = () => {
      this.#pending ??= this.prune().catch(() => { logEvent('workspace.retention.failed'); })
        .finally(() => { this.#pending = undefined; });
    };
    this.#timer = setInterval(tick, 300_000);
    tick();
  }

  stop() {
    clearInterval(this.#timer);
    return this.#pending;
  }
}
