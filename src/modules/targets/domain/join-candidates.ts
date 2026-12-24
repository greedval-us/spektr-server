import { admission } from './capacity-policy.ts';
import { AssignmentPlan, type Capacity, type Demand } from './assignment-plan.ts';
import { targetStatus } from '../../../contracts/targets.js';
import type { JoinWork, TargetRow } from './target.ts';

export type EligibleAccount = Capacity & {
  accountName: string;
  acceptsJoins: boolean;
  atCapacity: boolean;
  restricted: boolean;
  paced: boolean;
};
type QueueStatus = typeof targetStatus;
export type DueTarget = Pick<TargetRow, 'id' | 'account'> & {
  status: QueueStatus['pending' | 'assigned' | 'joining' | 'awaitingApproval'];
};

// Keep the load order supplied by the repository. Pacing a writer must not
// silently turn a paused reader into a substitute writer.
export class JoinCandidates {
  readonly approvalAccounts: readonly string[];
  readonly joinAccounts: readonly string[];
  readonly plan: AssignmentPlan;
  readonly #reader: string | undefined;

  constructor(eligible: readonly EligibleAccount[], excluded = new Set<string>(), demand: Demand = { pending: 0, oldestSeconds: 0 }) {
    this.approvalAccounts = eligible.map(a => a.accountName);
    const readers = eligible.filter(a => !excluded.has(a.accountName) && !a.atCapacity && !a.restricted);
    const writers = readers.filter(a => a.acceptsJoins);
    this.plan = new AssignmentPlan(writers, demand);
    this.joinAccounts = this.plan.ordered;
    this.#reader = writers.length ? undefined : readers.find(row => !admission(row))?.accountName;
  }

  get canAssignPending() { return !!this.plan.next || this.#reader !== undefined; }

  get canCheckNewTargets() {
    return this.joinAccounts.length > 0 || this.#reader !== undefined;
  }

  assign({ id, account, status }: DueTarget): JoinWork | null {
    if (status === targetStatus.awaitingApproval) {
      if (!account || !this.approvalAccounts.includes(account)) return null;
      return { id, accountName: account, previousAccount: account, readOnly: true };
    }
    // Only an unstarted assignment can move to another session.
    const retained = account !== null && this.joinAccounts.includes(account);
    if (status === targetStatus.joining && !retained) return null;
    const accountName = retained ? account : this.plan.next ?? this.#reader;
    if (!accountName) return null;
    return { id, accountName, previousAccount: account, readOnly: this.joinAccounts.length === 0 };
  }
}
