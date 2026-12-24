import type { CursorGuard } from './cursor-guard.ts';
import type { BoundaryScope } from './boundary-registry.ts';

// Never commit a calculated ID. Only a verified pre-window message or the end of
// an already inspected page can be used as a lower bound. Persist narrowing work.
export async function probeBoundary<T extends {id:number;date:number}>(
  guard: CursorGuard<T>, scope: BoundaryScope, last: number, top: number,
  probe: (offsetId: number) => Promise<T | undefined>) {
  let upper = scope.upper && scope.upper > last ? scope.upper : top;
  for (let i=0; i<3 && upper > last+1; i++) {
    const offsetId = last + Math.ceil((upper-last)/2);
    const row = await probe(offsetId);
    if (!row || row.id >= offsetId || row.id < last) break;
    const reason = guard.rejection(row,last-1);
    if (!reason) return { anchor: row.id, upper };
    if (reason !== 'not_before' || row.id <= last) break;
    upper = row.id;
  }
  return { anchor: upper === last+1 ? last : 0, upper };
}
