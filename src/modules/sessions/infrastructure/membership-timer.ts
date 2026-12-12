import type { Schedule } from '../ports/memberships.ts';

export const scheduleMembershipScan: Schedule = (delayMs, run) => {
  const timer = setTimeout(run, delayMs);
  timer.unref();
  return () => clearTimeout(timer);
};
