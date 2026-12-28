type Health = { state: string; phase: string; behind?: boolean|undefined; blocked?: boolean|undefined;
  stalled?: boolean|undefined; exhausted: number; pending: number };

export function collectionState({ state, phase, behind, blocked, stalled, exhausted, pending }: Health) {
  if (['archived','paused','unavailable','protected','offline','no_rules','error'].includes(state)) return state;
  if (state === 'waiting') return 'throttled';
  if (blocked) return 'boundary_unresolved';
  if (stalled || state === 'stale') return 'stalled';
  if (phase === 'error' || phase === 'unavailable') return phase;
  if (behind || state === 'lagging') return 'catching_up';
  if (exhausted) return 'review';
  if (pending) return 'retrying';
  return state === 'current' || state === 'visitor' ? 'live' : 'initializing';
}
