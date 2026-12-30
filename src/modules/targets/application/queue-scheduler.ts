import { isOperationError, type Session, type JoinWork } from '../domain/target.ts';

export interface QueueOperations {
  connectedSessions(): Session[];
  refreshSessionMemberships?(session: Session): void;
  onMembershipsChanged?(): Promise<void>;
  processRemoval(): Promise<boolean>;
  reconcileShared(online: Session[]): Promise<boolean>;
  reserve(preferApproval: boolean): Promise<JoinWork | null>;
  join(work: JoinWork): Promise<unknown>;
}

// Rotate between work types. A busy type consumes one dispatch slot, empty
// types are skipped immediately. PostgreSQL still decides eligibility and locks.
const order = ['removal', 'shared', 'join'] as const;

export class QueueScheduler {
  readonly #tasks: QueueOperations;
  #first = 0;
  #preferApproval = true;

  constructor(tasks: QueueOperations) {
    this.#tasks = tasks;
  }

  processNext = async (): Promise<boolean> => {
    const online = this.#tasks.connectedSessions();
    for (const session of online) this.#tasks.refreshSessionMemberships?.(session);
    const first = this.#first;
    for (let offset = 0; offset < order.length; offset++) {
      const index = (first + offset) % order.length;
      const kind = order[index];
      // Advance before awaiting so a failing handler cannot monopolize the worker.
      this.#first = (index + 1) % order.length;
      if (kind === 'join') {
        if (await this.#processJoin()) return true;
      } else {
        const handled = kind === 'removal'
          ? await this.#tasks.processRemoval()
          : online.length > 1 && await this.#tasks.reconcileShared(online);
        if (!handled) continue;
        // Both paths can remove memberships without publishing a new snapshot.
        await this.#tasks.onMembershipsChanged?.();
        return true;
      }
    }
    return false;
  };

  async #processJoin(): Promise<boolean> {
    const work = await this.#tasks.reserve(this.#preferApproval);
    if (!work) return false;
    // An old import and overdue approvals must both advance. Only the
    // applicant's read-only check consumes an approval turn.
    this.#preferApproval = !(work.readOnly && work.previousAccount === work.accountName);
    try {
      await this.#tasks.join(work);
    } catch (error) {
      // Classified failures already have a durable retry or a reservation.
      if (!isOperationError(error)) throw error;
    }
    return true;
  }
}

export function createTargetQueue(tasks: QueueOperations) {
  return new QueueScheduler(tasks).processNext;
}
