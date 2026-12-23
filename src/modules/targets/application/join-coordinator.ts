import { canAttemptJoin, targetStatus } from '../../../contracts/targets.js';
import { positiveId, requireAccountName } from '../../../request-validation.js';
import { target } from '../domain/presentation.ts';
import type { Inspection, JoinWork, Session, Target, TargetRow } from '../domain/target.ts';
import type { MembershipDirectory, TelegramAccount, TelegramGateway } from '../ports/accounts.ts';
import type { JoinRepository, LockedTarget } from '../ports/repository.ts';
import { inspectTarget, resolveMembership } from './join-inspection.ts';
import { joinClaimed } from './claimed-join.ts';

type Preparation = { result: TargetRow } | { inspected: Inspection };
type Snapshot = { probes: Session[]; candidate: Session; sessions: Session[]; sessionNames: string[] | null };

export class JoinCoordinator {
  readonly #repository: JoinRepository;
  readonly #gateway: TelegramGateway;
  readonly #directory: MembershipDirectory;

  constructor(repository: JoinRepository, gateway: TelegramGateway, directory: MembershipDirectory) {
    this.#repository = repository;
    this.#gateway = gateway;
    this.#directory = directory;
  }

  join = async (work: JoinWork): Promise<Target> => {
    const { id, accountName, readOnly = false } = work;
    positiveId(id);
    requireAccountName(accountName);
    return this.#repository.withLocks(work, async store => {
      const account = this.#gateway.account(accountName, store.signal);
      const candidate = { accountName, userId: account.userId };
      const row = await store.claim(account.userId, true);
      const finish = async (claimed: TargetRow, inspected?: Inspection) =>
        target(await joinClaimed(claimed, account, store.claimed(claimed, account.userId), inspected));

      if (row.status === targetStatus.awaitingApproval) {
        if (row.chat_id) this.#directory.refresh?.(candidate);
        return finish(row);
      }
      if (await store.cancelRemovedAlias(row, row.chat_id)) return target({ ...row, status: targetStatus.removed });
      if (!canAttemptJoin(row.status)) return finish(row);
      const prepared = await this.#prepare(store, row, account, candidate, readOnly);
      if ('result' in prepared) return target(prepared.result);
      return finish(await store.claim(account.userId, false), prepared.inspected);
    });
  };

  #probes(sessions: Session[]) {
    if (this.#directory.assignmentProbes) return this.#directory.assignmentProbes(sessions);
    return this.#directory.ready(sessions) ? [] : null;
  }

  // Preflight can resolve the target without a submission. Only an inspected
  // peer may proceed to the final claim, which rechecks all account limits.
  async #prepare(store: LockedTarget, row: TargetRow, account: TelegramAccount,
    candidate: Session, readOnly: boolean): Promise<Preparation> {
    const sessions = this.#directory.online(candidate);
    const probes = this.#probes(sessions);
    if (!probes || probes.some(s => s.accountName === candidate.accountName)) return { result: row };
    const sessionNames = await this.#directory.savedAndOnline(sessions);
    const cached = !probes.length && await store.cover(row, { sessionNames });
    if (cached) {
      const removed = await store.cancelRemovedAlias(cached, cached.chat_id);
      return { result: removed ? { ...cached, status: targetStatus.removed } : cached };
    }
    const current = await inspectTarget(store, row, account);
    if (row.status === targetStatus.joining && current.status === targetStatus.joined) {
      return { result: await store.confirmJoined(current.chatId) };
    }
    const { chatId, owner } = await resolveMembership(store, row, current, this.#gateway, candidate, sessions, probes);
    if (await store.cancelRemovedAlias(row, chatId)) return { result: { ...row, status: targetStatus.removed } };
    const covered = await store.cover(row, { chatId, owner, sessionNames });
    if (covered || owner || readOnly) return { result: covered ?? row };
    const deferred = await this.#defer(store, row, chatId, { candidate, sessions, sessionNames, probes });
    return deferred ? { result: deferred } : { inspected: { ...current, chatId } };
  }

  async #defer(store: LockedTarget, row: TargetRow, chatId: string,
    { candidate, sessions, sessionNames, probes }: Snapshot): Promise<TargetRow | null> {
    const original = new Map(sessions.map(s => [s.accountName, s.userId]));
    const offline = (sessionNames ?? []).filter(name => !original.has(name));
    if (await store.offlineUnknown(offline, chatId)) return row;
    const latest = this.#directory.online(candidate);
    const required = this.#probes(latest);
    if (!required || required.some(s => !probes.some(p => p.accountName === s.accountName && p.userId === s.userId))) return row;
    if (latest.length !== sessions.length || latest.some(s => original.get(s.accountName) !== s.userId)) return row;
    const deferred = await store.defer(row, chatId, latest);
    if (deferred || !chatId) return deferred;
    // Do not resubmit a request whose original peer reservation was removed.
    if (await store.hasOtherApproval(chatId)) return row;
    await store.releaseAlias(chatId);
    return null;
  }
}
