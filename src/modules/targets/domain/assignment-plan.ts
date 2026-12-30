import { admission, discussionBudget, GlobalAdmission, joinPause, measuredCoverage } from './capacity-policy.ts';

export type Workload = {
  pressure?: 'normal'|'elevated'|'high'|'critical';
  stalled?: number;
  fresh?: number;
  warming?: boolean;
  queueMs?: number;
  localQueueP90Ms?: number;
  schedulerSparePercent?: number;
  recovering?: boolean;
  slowing?: boolean;
  rpcMs?: number;
  deferred?: number;
  discussions?: number;
  monitoredChannels?: number;
  capacity?: number;
  sweepSeconds?: number;
  requestsPerFreshCheck?: number;
  accountGapMs?: number;
  atRisk?: number;
  overdue300s?: number;
  requests5m?: number;
  freshChecks5m?: number;
  observedSeconds?: number;
  oldestUncheckedSeconds?: number;
  requests: number;
  messages: number;
  delay: number;
  suspended: boolean;
};
export type Capacity = {
  accountName: string;
  paced: boolean;
  groups?: number;
  secondsSinceJoin?: number;
  channels?: number;
  waiting?: number;
  workload?: Workload;
};
export type Demand = { pending: number; oldestSeconds: number; secondsSinceAssignment?: number };
export type Allocation = { load: number; planned: number; reason: string; nextSeconds?: number };

// Scores are comparable across sessions. One hundred points corresponds to
// a busy reference account, not an imposed Telegram membership limit.
function score(row: Omit<Capacity, 'accountName' | 'paced'>) {
  const work = row.workload;
  const groups = row.groups ?? 0;
  const waiting = row.waiting ?? 0;
  const discussions = work?.monitoredChannels ?? work?.discussions ?? row.channels ?? 0;
  const coverage = work && measuredCoverage(work);
  const requests = Math.max(work?.requests ?? 0, coverage?.requestsPerHour ?? 0);
  const deferredShare = (work?.deferred ?? 0) / Math.max(1, discussions);
  return 25 * groups / 80 + 25 * discussions / 50 +
    20 * requests / 1200 + 15 * (work?.messages ?? 0) / 5000 +
    10 * (coverage?.age ?? 0) + 10 * (coverage?.utilization ?? 0) +
    10 * Math.min(1, (work?.delay ?? 0) / 900) + 5 * waiting / 10 +
    10 * Math.min(1, (work?.fresh ?? 0) / 180) + 10 * Math.min(1, (work?.localQueueP90Ms ?? work?.queueMs ?? 0) / 5000) +
    10 * Math.min(1, work?.stalled ?? 0) + 15 * Math.min(1, deferredShare) +
    10 * Math.min(1, (work?.rpcMs ?? 0) / 2000);
}

// A replacement is already collecting this channel. No join slot is needed,
// but do not propose a paused reader or one missing its collection deadline.
export function replacementLoad(workload: Workload | undefined) {
  if (!workload || workload.suspended || workload.recovering || !measuredCoverage(workload).slots) return null;
  const row = { workload };
  return Math.round(score(row) + 10 * discussionBudget(row).utilization);
}

// Raise the lightest accounts together. Compute shares in O(n log n) even
// for large imports, without assigning ownership before peer verification.
export class AssignmentPlan {
  readonly ordered: string[];
  readonly allocations = new Map<string, Allocation>();
  readonly limited: boolean;
  readonly next: string | undefined;

  constructor(rows: Capacity[], demand: Demand) {
    const global = new GlobalAdmission(demand);
    const oldestSeconds = Math.min(demand.oldestSeconds, demand.secondsSinceAssignment ?? Infinity);
    const ranked = rows.map(row => {
      const { slots, utilization } = discussionBudget(row);
      return { row, slots, load: score(row) + 10 * utilization };
    }).sort((a,b) => a.load - b.load);
    this.ordered = ranked.filter(x => !x.row.paced && !joinPause(x.row.workload)).map(x => x.row.accountName);
    const open = ranked.filter(x => !admission(x.row));
    const permit = !open.length && !global.wait ? ranked.find(x => global.eligible(x.row,x.load)) : undefined;
    this.limited = !!permit;
    const pool = permit ? [permit] : open;
    const pending = permit ? 1 : demand.pending;
    const step = 25 / 80;
    // Each account contributes to balancing only until its estimated five-
    // minute budget is filled. Redistribute unused shares without a per-job loop.
    const events = pool.flatMap(({ load, slots }) => [
      { level: load, delta: 1 }, { level: load + step * Math.min(slots, pending), delta: -1 },
    ]).sort((a, b) => a.level - b.level);
    let remaining = pending, active = 0;
    let level = pool[0]?.load ?? 0;
    for (const event of events) {
      const cost = (event.level - level) * active / step;
      if (active && cost >= remaining) {
        level += remaining * step / active;
        break;
      }
      remaining -= cost;
      level = event.level;
      active += event.delta;
    }
    let assigned = 0;
    const shares = pool.map(({row,load,slots}) => {
      const target = Math.min(slots, Math.max(0, (level - load) / step));
      const planned = Math.floor(target);
      assigned += planned;
      return { row, planned, slots, fraction: target - planned };
    });
    shares.sort((a,b) => b.fraction - a.fraction);
    const quotas = new Map(shares.map(({row,planned,slots},i) =>
      [row.accountName, Math.min(slots, planned + Number(i < pending - assigned))]));
    for (const {row,load} of ranked) {
      const planned = quotas.get(row.accountName) ?? 0;
      // Allow nearby peers to absorb rounding and avoid idle slots. If no
      // assignment progressed for two hours, lift the soft limit for one turn.
      const spread = load - (pool[0]?.load ?? 0);
      const balanced = !pending || spread <= 1 || (planned > 0 && spread <= 5) || oldestSeconds >= 7200;
      const eligible = global.eligible(row,load);
      const reason = admission(row, permit?.row === row) || (row.paced ? 'cooldown' : !balanced ? 'balancing' : '');
      this.allocations.set(row.accountName, { load: Math.round(load), planned, reason,
        ...(eligible && global.wait && {nextSeconds:global.wait}) });
      if (!reason) this.next ??= row.accountName;
    }
  }
}
