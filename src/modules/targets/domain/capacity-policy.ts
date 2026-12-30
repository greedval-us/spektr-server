import type { Capacity, Demand, Workload } from './assignment-plan.ts';
import { telegramRequestSchedule } from '../../../config/telegram.js';

// Adaptive slowing is triggered by rate limits on multiple accounts. Do not
// spend the apparent idle slots created by those enforced pauses on new joins.
export function joinPause(work?: Workload) {
  if (work?.suspended) return 'unhealthy';
  if (work?.recovering) return 'recovering';
  if (work?.slowing || (work?.schedulerSparePercent ?? 100) < 10) return 'global_capacity';
  return '';
}

const limited = (work: Workload) => work.pressure === 'high' || work.pressure === 'critical';

const forecastSeconds = 300;
export const commentDeadlineSeconds = 30 * 60;

// The five-minute projection includes spare dispatcher slots. A slow sweep
// may never claim those slots, so also limit growth by completed checks.
export function measuredCoverage(work: Workload) {
  const channels = work.monitoredChannels ?? work.discussions ?? 0;
  const checks = work.freshChecks5m;
  const mature = (work.observedSeconds ?? 0) >= forecastSeconds;
  const limit = mature && checks !== undefined && channels
    ? Math.floor(checks * commentDeadlineSeconds / forecastSeconds) : Infinity;
  const oldest = work.oldestUncheckedSeconds ?? 0;
  const slots = oldest >= commentDeadlineSeconds ? 0 : Math.max(0, limit - channels);
  const utilization = Math.min(1, channels / Math.max(1, limit));
  const age = Math.min(1, oldest / forecastSeconds);
  const requestsPerHour = mature ? (work.requests5m ?? 0) * 3600 / forecastSeconds : 0;
  return { slots, utilization, age, requestsPerHour };
}

// The peer type is unknown before resolution. Reserve one possible discussion
// per waiting application. A missing forecast leaves the existing gates intact.
export function discussionBudget({ workload, waiting = 0, channels = 0 }: Pick<Capacity, 'workload' | 'waiting' | 'channels'>) {
  if (!workload) return { slots: Infinity, utilization: 0 };
  const { monitoredChannels = workload.discussions ?? channels, capacity = Infinity, sweepSeconds = 0,
    requestsPerFreshCheck = 0, accountGapMs = telegramRequestSchedule.accountGapMs } = workload;
  const measured = Number.isFinite(sweepSeconds) && sweepSeconds > 0 ? sweepSeconds : 0;
  const maxChannels = Number.isSafeInteger(capacity) && capacity >= 0 ? capacity : Infinity;
  // New channels cannot cost less than the observed per-channel time or
  // the pacing interval for the measured RPC count. Do not count both twice.
  const paced = requestsPerFreshCheck * accountGapMs / 1000;
  const price = Math.max(measured / Math.max(1, monitoredChannels), Number.isFinite(paced) ? paced : 0);
  const timeSlots = measured > 0 && price > 0 ? Math.floor((forecastSeconds - measured) / price) : Infinity;
  const available = Math.min(maxChannels - monitoredChannels, timeSlots, measuredCoverage(workload).slots);
  const slots = workload.atRisk || workload.overdue300s ? 0 : Math.max(0, available - waiting);
  const utilization = Math.min(1, Math.max(measured, price * monitoredChannels) / forecastSeconds);
  return { slots, utilization };
}

// Admission only. Existing ownership, approval monitoring and the Telegram pacing
// lock remain independent of the soft balancing threshold.
export function admission(row: Capacity, permit = false) {
  const work = row.workload;
  if (!work) return '';
  const pause = joinPause(work);
  if (pause) return pause;
  if (limited(work) && (work.localQueueP90Ms ?? 0) > 5000) return 'local_capacity';
  if (!discussionBudget(row).slots) return 'deadline_risk';
  if (limited(work) && !permit) return 'capacity';
  if (work.warming && (row.waiting ?? 0) >= 1) return 'warming';
  // A shared queue alone says little about an individual reader. Require
  // local backlog and observed delay too before blocking new assignments.
  if ((work.deferred ?? 0) >= Math.max(4, (work.discussions ?? 0) / 3) &&
      (work.queueMs ?? 0) >= 3000 && ((work.fresh ?? 0) > 180 || work.delay > 900 || work.stalled)) return 'capacity';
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
    // Total RPC wait includes other readers. Only substitute the account's own
    // P90 if spare capacity was measured by the same live scheduler.
    if (!w || !limited(w) || admission(row, true)) return false;
    const queue = w.schedulerSparePercent === undefined ? w.queueMs : w.localQueueP90Ms;
    return !!this.#pending && !row.paced &&
      w.warming === false && w.stalled === 0 && (queue ?? Infinity) <= 5000 &&
      (w.fresh ?? Infinity) <= 180 && w.delay <= 900 && load < 60 && (row.groups ?? Infinity) < 80 &&
      (row.secondsSinceJoin ?? Infinity) >= 9000;
  }
}
