import type { Capacity, Demand } from './assignment-plan.ts';

// Admission only. Existing ownership, approval monitoring and the Telegram pacing
// lock remain independent of the soft balancing threshold.
export function admission(row: Capacity, permit = false) {
  const work = row.workload;
  if (!work) return '';
  if (work.suspended) return 'unhealthy';
  if (work.pressure === 'critical' && !permit) return 'capacity';
  if (work.warming && (row.waiting ?? 0) >= 1) return 'warming';
  // A shared queue alone says little about an individual reader. Require
  // local backlog and observed delay too before blocking new assignments.
  if ((work.deferred ?? 0) >= Math.max(4, (work.discussions ?? 0) / 3) &&
      (work.queueMs ?? 0) >= 3000 && ((work.fresh ?? 0) > 180 || work.delay > 900 || work.stalled)) return 'capacity';
  if (work.pressure === 'high' &&
      ((row.secondsSinceJoin ?? Infinity) < 9000 || work.stalled || (work.queueMs ?? 0) > 5000 ||
       (work.fresh ?? 0) > 180)) return 'capacity';
  if (work.pressure === 'elevated' && (row.secondsSinceJoin ?? Infinity) < 5400) return 'capacity';
  return '';
}

export class GlobalAdmission {
  readonly wait: number;
  readonly #pending: number;

  constructor(demand: Demand) {
    this.#pending = demand.pending;
    this.wait = Math.max(0, 900 - (demand.secondsSinceAssignment ?? 0));
  }

  eligible(row: Capacity, load: number) {
    const w = row.workload;
    return !!this.#pending && !row.paced && w?.pressure === 'critical' && !w.suspended &&
      w.warming === false && w.stalled === 0 && (w.queueMs ?? Infinity) <= 5000 &&
      (w.fresh ?? Infinity) <= 180 && w.delay <= 900 && load < 60 && (row.groups ?? Infinity) < 80 &&
      (row.secondsSinceJoin ?? Infinity) >= 9000;
  }
}
