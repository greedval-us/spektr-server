import type { Snapshot } from '../../ports/history.ts';
import type { unreadDialogs } from './unread-dialogs.js';

// Reachability can change independently of the retry clock. A missing dialog
// is never evidence that the corresponding history has been processed.
export async function boundaryRecovery(snapshot: Snapshot | undefined, dialogs: Awaited<ReturnType<typeof unreadDialogs>>) {
  const history = new Set<string>();
  const comments = new Set<string>();
  const registry = snapshot?.boundaries;
  if (registry && snapshot) for (const row of registry.due()) {
    const [type, id, topic] = row.source.split(':');
    if (!id || !dialogs.readable.has(id)) continue;
    if (type === 'discussion' && dialogs.discussions.has(id)) comments.add(id);
    if (type !== 'history') continue;
    const saved = snapshot.cursors.get(id + ':' + topic);
    const top = dialogs.tops.get(id);
    if (saved !== undefined && (saved > row.cursor || (topic === '0' && top && saved >= top))) {
      await registry.scope(row.source,row.start,row.cursor).resolve();
    } else if (topic !== '0' || (top && top > (saved ?? 0))) history.add(id);
  }
  return { history, comments };
}
