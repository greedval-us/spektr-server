import type { Pool } from 'pg';
import type { SqlConnection as Connection } from '../../../db/session-locks.ts';
import { targetStatus } from '../../../contracts/targets.js';
import { readTargetPage, requestMembershipRecheck, retryFailedTarget, withImportedTarget, withTargetLocks,
  claim, hasOtherApproval } from './postgres/target-store.ts';
import { claimedJoinStore, saveJoinResult } from './postgres/join-results.ts';
import { recordJoinError } from './postgres/join-failures.js';
import { coverTarget, reopenDepartedTarget, releaseDepartedAlias } from './postgres/target-coverage.ts';
import { deferAmbiguousJoin, offlineCoverageUnknown, mayInspect, noteInspectionLimit } from './postgres/coverage-checks.ts';
import { cancelRemovedAlias, requestTargetRemoval } from './postgres/target-removals.js';
import { insertPendingBatch } from './postgres/target-batch.ts';
import type { BatchEntry, JoinWork, ParsedReference, TargetRow } from '../domain/target.ts';
import type { ImportedTarget, JoinRepository, LockedTarget, Page, PendingBatch, Removal, RemovalResult,
  Scope, TargetCommands, TargetPage, TargetQueries } from '../ports/repository.ts';

function evidence(db: Connection): Pick<LockedTarget, 'cover' | 'cancelRemovedAlias'> {
  return {
    cover: (row, details) => coverTarget(db, row, details),
    cancelRemovedAlias: (row, chatId) => cancelRemovedAlias(db, row, chatId),
  };
}

export class PostgresTargets implements TargetCommands, TargetQueries, JoinRepository {
  readonly #pool: Pool;
  readonly #interval: number | undefined;

  constructor(pool: Pool, interval?: number) {
    this.#pool = pool;
    this.#interval = interval;
  }

  page(request: Page, scope?: Scope): Promise<TargetPage> {
    return readTargetPage(this.#pool, request, scope);
  }

  retry(id: string): Promise<TargetRow> {
    return retryFailedTarget(this.#pool, id);
  }

  remove(selection: Removal): Promise<RemovalResult> {
    return requestTargetRemoval(this.#pool, selection);
  }

  insertPending = (entries: BatchEntry[], cancelled: () => boolean): Promise<PendingBatch> =>
    insertPendingBatch(this.#pool, entries, cancelled);

  import<T>(reference: ParsedReference, run: (store: ImportedTarget, row: TargetRow) => Promise<T>): Promise<T> {
    return withImportedTarget(this.#pool, reference, (db, row) => run({
      ...evidence(db),
      requestRecheck: id => requestMembershipRecheck(db, id),
      reopen: current => reopenDepartedTarget(db, current),
    }, row));
  }

  withLocks<T>(work: JoinWork, run: (store: LockedTarget) => Promise<T>): Promise<T> {
    const { id, accountName, previousAccount, readOnly = false } = work;
    return withTargetLocks(this.#pool, accountName, id, (db, locks) =>
      run({
        ...evidence(db),
        ...locks,
        signal: db.signal,
        claim: (userId, inspecting) => claim(db, id, accountName, userId, { previousAccount, readOnly, inspecting }),
        claimed: (row, userId) => claimedJoinStore(db, row, userId, this.#interval),
        recordError: (row, error) => recordJoinError(db, row, error, accountName, readOnly),
        mayInspect: session => mayInspect(db, session),
        noteLimit: (session, error) => noteInspectionLimit(db, session, error),
        offlineUnknown: (names, chatId) => offlineCoverageUnknown(db, names, chatId),
        defer: (row, chatId, sessions) => deferAmbiguousJoin(db, row, chatId, accountName, sessions),
        hasOtherApproval: chatId => hasOtherApproval(db, chatId, id),
        releaseAlias: async chatId => { await releaseDepartedAlias(db, chatId, id); },
        confirmJoined: chatId => saveJoinResult(db, id, targetStatus.joined, chatId),
      }));
  }
}
