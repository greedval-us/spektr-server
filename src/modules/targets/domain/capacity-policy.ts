import type { Capacity } from './assignment-plan.ts';

// Admission only. Existing ownership, approval monitoring and the Telegram pacing
// lock remain independent of the soft balancing threshold.
export function admission(row: Capacity) {
  const work = row.workload;
  if (!work) return '';
  if (work.suspended) return 'unhealthy';
  if (work.pressure === 'critical') return 'capacity';
  if (work.warming && (row.waiting ?? 0) >= 1) return 'warming';
  if (work.pressure === 'high' &&
      ((row.secondsSinceJoin ?? Infinity) < 9000 || work.stalled || (work.queueMs ?? 0) > 5000 ||
       (work.fresh ?? 0) > 180)) return 'capacity';
  if (work.pressure === 'elevated' && (row.secondsSinceJoin ?? Infinity) < 5400) return 'capacity';
  return '';
}
