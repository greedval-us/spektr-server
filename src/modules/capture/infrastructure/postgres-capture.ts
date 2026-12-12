import type { Pool, PoolClient } from 'pg';
import { transaction } from '../../../db/pool.js';
import { failure } from '../../../errors.js';
import type { Selection } from '../domain/capture.ts';
import type { CaptureRepository, CaptureTransaction, CatalogQuery, SendCatalog } from '../ports/repository.ts';
import { captureRevisions, loadCapturePolicies } from './postgres/capture-policies.ts';
import { listCaptureScenarios, removeScenario, saveScenario, streamCaptureScenarios } from './postgres/capture-scenarios.js';
import { assignCapture, selectedMemberships } from './postgres/chat-capture.js';

function writer(db: PoolClient): CaptureTransaction {
  return {
    revisions: scope => captureRevisions(db, scope),
    policies: accounts => loadCapturePolicies(db, accounts),
    save: input => saveScenario(db, input),
    remove: input => removeScenario(db, input),
    assign: input => assignCapture(db, input),
  };
}

export class PostgresCapture implements CaptureRepository {
  readonly #pool: Pool;

  constructor(pool: Pool) { this.#pool = pool; }

  revisions(scope?: string[]) { return captureRevisions(this.#pool, scope); }
  policies(accounts: string[]) { return loadCapturePolicies(this.#pool, accounts); }
  list(query?: CatalogQuery) { return listCaptureScenarios(this.#pool, query); }
  stream(send: SendCatalog) { return streamCaptureScenarios(this.#pool, send); }
  selected(selection: Selection) { return selectedMemberships(this.#pool, selection); }

  async transaction<T>(run: (writer: CaptureTransaction) => Promise<T>): Promise<T> {
    try {
      return await transaction(this.#pool, (db: PoolClient) => run(writer(db)));
    } catch (error) {
      if (error instanceof Error && 'code' in error) {
        if (error.code === '23505') throw failure('ALREADY_EXISTS');
        if (error.code === '23503') throw failure('NOT_FOUND');
      }
      throw error;
    }
  }
}
