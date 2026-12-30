import type { RpcActivity } from './rpc-activity.ts';

type Input = ReturnType<RpcActivity['recent']> & {
  observedSeconds: number;
  ages: number[];
  waitSeconds: number;
  stale: boolean;
  recovering: boolean;
  pressure: ReturnType<NonNullable<RpcActivity['pressure']>>;
  admission: ReturnType<NonNullable<RpcActivity['admission']>> | undefined;
  pacing: ReturnType<NonNullable<RpcActivity['pacing']>> | undefined;
};

const deadline = 300;

// A projection never grants a Telegram slot. Preserve the observed cost of
// other workloads and share only the unused part of the global scheduler.
function estimatedCapacity(input: Input, cost: number, seconds: number) {
  const { pacing, admission, freshRequests5m, requests5m, waitSeconds, stale } = input;
  if (!pacing?.accountGapMs || !admission?.globalGapMs || !admission.activeAccounts || !cost) return;
  if (waitSeconds || stale) return 0;
  const multiplier = deadline / seconds;
  const global = deadline * 1000 / admission.globalGapMs;
  const local = deadline * 1000 / pacing.accountGapMs;
  const share = global / admission.activeAccounts;
  const spare = share * admission.schedulerSparePercent / 100;
  // A shared logical read does not create extra physical RPC budget.
  const fresh = Math.min(requests5m, freshRequests5m) * multiplier;
  const other = requests5m * multiplier - fresh;
  const available = Math.max(0, Math.min(local - other, share, fresh + spare));
  return available / Math.max(1, cost);
}

export function discussionProjection(input: Input) {
  const { ages, freshChecks5m, freshRequests5m, observedSeconds, admission, pacing, pressure } = input;
  const seconds = Math.min(deadline, observedSeconds);
  const cost = freshChecks5m ? freshRequests5m / freshChecks5m : undefined;
  const measured = ages.length > 0 && seconds >= 60 && freshChecks5m > 0;
  const slots = measured && cost !== undefined ? estimatedCapacity(input, cost, seconds) : undefined;
  const capacity = slots !== undefined ? Math.floor(slots) : undefined;
  // Intentional pauses between quiet polls are not work. Prefer dispatch
  // capacity when known, falling back to measured throughput without it.
  const cadence = !measured || input.stale || input.waitSeconds || slots === 0 ? undefined :
    slots !== undefined ? deadline / slots : seconds / freshChecks5m;
  const sweepSeconds = cadence ? Math.ceil(ages.length * cadence) : undefined;

  // Prioritize the oldest check first. With no rate sample, report the
  // known age warning alone instead of manufacturing a deadline forecast.
  ages.sort((a, b) => b - a);
  const idle = slots === undefined ? ages.at(-1) ?? 0 : 0;
  const atRisk = ages.filter((age, index) => age >= 240 || age + input.waitSeconds > deadline ||
    (cadence && age + Math.max(0, cadence * (index + 1) - idle) > deadline)).length;
  const risks = [];
  if (input.waitSeconds) risks.push('telegram_wait');
  if (input.stale) risks.push('stale_session');
  if (admission?.slowing || pacing?.recovering) risks.push('slowdown');
  if (pressure === 'high' || pressure === 'critical' || (admission?.schedulerSparePercent ?? 100) <= 20) risks.push('rpc_load');
  if ((admission?.localQueueP90Ms ?? 0) >= 5000) risks.push('queue');
  if (input.recovering) risks.push('recovery');
  if ((ages[0] ?? 0) > deadline) risks.push('overdue');
  if (capacity !== undefined && capacity < ages.length) risks.push('insufficient_capacity');
  return {
    atRisk, risks,
    ...(ages.length && { oldestUncheckedSeconds: Math.floor(ages[0]!) }),
    ...(sweepSeconds !== undefined && { sweepSeconds }),
    ...(cost !== undefined && { requestsPerFreshCheck: cost }),
    ...(capacity !== undefined && { capacity }),
  };
}
