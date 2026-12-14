import { utils } from 'teleproto';
import type { DiscussionRotation } from '../../domain/discussion-rotation.ts';
import { safeError } from '../../../../telegram/group-errors.js';
import type { HistoryPage, HistoryTask } from './types.ts';
import type { Visitor } from '../../ports/history.ts';
import type { unreadDialogs } from './unread-dialogs.js';

type Dialogs = Awaited<ReturnType<typeof unreadDialogs>>;
type RoundOptions = {
  visitors: Visitor[];
  rotation: DiscussionRotation;
  available(chat: HistoryTask): boolean;
  availableHistory(): boolean;
  after: string | null;
  priority: Set<string>;
  saveHistory(id: string): Promise<void>;
  savePosition(id: string): Promise<void>;
  readPage(chat: HistoryTask): Promise<HistoryPage[]>;
  check(): void;
};

export async function readInRounds(dialogs: Dialogs, options: RoundOptions) {
  const { visitors, rotation, savePosition, readPage, check, available, availableHistory, after, priority, saveHistory } = options;
  const idOf = (task: HistoryTask) => 'lookup' in task ? task.lookup.chatId : utils.getPeerId(task.entity);
  const ordinary: HistoryTask[] = [...dialogs.pending, ...visitors.map(lookup => ({ lookup }))];
  const start = ordinary.findIndex(task => idOf(task) === after) + 1;
  let pending: HistoryTask[] = [...ordinary.slice(start), ...ordinary.slice(0, start),
    ...rotation.selected.map(id => dialogs.discussions.get(id)).filter(chat => chat !== undefined)];
  pending.sort((a, b) => Number(priority.has(idOf(b))) - Number(priority.has(idOf(a))));
  let lastHistory = '';
  let firstRound = true;
  let failure;
  // A large backlog gets one page per round, as do quieter peers.
  while (pending.length) {
    const next: HistoryPage[] = [];
    for (const chat of pending) {
      if (chat.discussion && !rotation.takePage()) continue;
      if (!available(chat)) {
        if (chat.discussion) rotation.postpone();
        continue;
      }
      if (firstRound && !chat.discussion) lastHistory = idOf(chat);
      try {
        next.push(...await readPage(chat));
      } catch (error) {
        const classified = safeError(error);
        if (classified.code === 'RESOURCE_EXHAUSTED') throw classified;
        check();
        failure ??= classified;
      }
      if (firstRound && chat.discussion) await savePosition(utils.getPeerId(chat.entity));
    }
    if (firstRound && lastHistory && !availableHistory()) await saveHistory(lastHistory);
    firstRound = false;
    pending = next;
  }
  if (failure) throw failure;
}
