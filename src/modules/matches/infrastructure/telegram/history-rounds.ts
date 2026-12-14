import { utils } from 'teleproto';
import { safeError } from '../../../../telegram/group-errors.js';
import type { HistoryPage, HistoryTask } from './types.ts';
import type { Visitor } from '../../ports/history.ts';
import type { unreadDialogs } from './unread-dialogs.js';

type Dialogs = Awaited<ReturnType<typeof unreadDialogs>>;
type RoundOptions = {
  visitors: Visitor[];
  discussionOrder: Set<string>;
  discussionPagesPerSweep: number;
  readPage(chat: HistoryTask): Promise<HistoryPage[]>;
  check(): void;
};

export async function readInRounds(dialogs: Dialogs, { visitors, discussionOrder, discussionPagesPerSweep, readPage, check }: RoundOptions) {
  for (const id of discussionOrder) {
    if (!dialogs.discussions.has(id)) discussionOrder.delete(id);
  }
  for (const id of dialogs.discussions.keys()) discussionOrder.add(id);
  const selected = Array.from(discussionOrder).slice(0, discussionPagesPerSweep);
  let pending: HistoryTask[] = [...dialogs.pending, ...selected.map(id => dialogs.discussions.get(id)).filter(chat => chat !== undefined),
    ...visitors.map(lookup => ({ lookup }))];
  let discussionPages = discussionPagesPerSweep;
  let failure;
  // A large backlog gets one page per round, as do quieter peers.
  while (pending.length) {
    const next: HistoryPage[] = [];
    for (const chat of pending) {
      if (chat.discussion) {
        if (discussionPages === 0) continue;
        discussionPages--;
      }
      try {
        next.push(...await readPage(chat));
      } catch (error) {
        const classified = safeError(error);
        if (classified.code === 'RESOURCE_EXHAUSTED') throw classified;
        check();
        failure ??= classified;
      }
      if (chat.discussion) {
        const id = utils.getPeerId(chat.entity);
        discussionOrder.delete(id);
        discussionOrder.add(id);
      }
    }
    pending = next;
  }
  if (failure) throw failure;
}
