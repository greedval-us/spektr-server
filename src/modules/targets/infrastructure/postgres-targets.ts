import type { Pool, PoolClient } from 'pg';
import { targetStatus } from '../../../contracts/targets.js';
import { readTargetPage, requestMembershipRecheck, retryFailedTarget, withImportedTarget, withTargetLocks,
  claim, hasOtherApproval } from './postgres/target-store.js';
import { claimedJoinStore, saveJoinResult } from './postgres/join-results.js';
import { recordJoinError } from './postgres/join-failures.js';
import { coverTarget, reopenDepartedTarget, releaseDepartedAlias } from './postgres/target-coverage.js';
import { deferAmbiguousJoin, offlineCoverageUnknown, mayInspect, noteInspectionLimit } from './postgres/coverage-checks.js';
import { cancelRemovedAlias, requestTargetRemoval } from './postgres/target-removals.js';
import { insertPendingBatch } from './postgres/target-batch.js';
import type { BatchEntry, JoinWork, ParsedReference, TargetRow } from '../domain/target.ts';
import type { ImportedTarget, JoinRepository, LockedTarget, Page, Removal, Scope, TargetCommands,
  TargetQueries } from '../ports/repository.ts';

type Connection = Pick<PoolClient, 'query'>;
type LockOperations = Pick<LockedTarget, 'lockInspection' | 'lockAccount'>;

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

  page(request: Page, scope?: Scope) {
    return readTargetPage(this.#pool, request, scope);
  }

  retry(id: string) {
    return retryFailedTarget(this.#pool, id);
  }

  remove(selection: Removal) {
    return requestTargetRemoval(this.#pool, selection);
  }

  insertPending = (entries: BatchEntry[], cancelled: () => boolean) =>
    insertPendingBatch(this.#pool, entries, cancelled);

  import<T>(reference: ParsedReference, run: (store: ImportedTarget, row: TargetRow) => Promise<T>): Promise<T> {
    return withImportedTarget(this.#pool, reference, (db: Connection, row: TargetRow) => run({
      ...evidence(db),
      requestRecheck: id => requestMembershipRecheck(db, id),
      reopen: current => reopenDepartedTarget(db, current),
    }, row));
  }

  withLocks<T>(work: JoinWork, run: (store: LockedTarget) => Promise<T>): Promise<T> {
    const { id, accountName, previousAccount, readOnly = false } = work;
    return withTargetLocks(this.#pool, accountName, id, (db: Connection & { signal: AbortSignal }, locks: LockOperations) =>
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
