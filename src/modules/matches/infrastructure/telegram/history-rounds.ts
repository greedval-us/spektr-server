import { rotateChats } from '../../domain/chat-rotation.ts';
import { utils } from 'teleproto';
import type { DiscussionRotation } from '../../domain/discussion-rotation.ts';
import { safeError } from '../../../../telegram/group-errors.js';
import type { HistoryPage, HistoryTask } from './types.ts';
import type { Visitor } from '../../ports/history.ts';
import type { unreadDialogs } from './unread-dialogs.js';

type Dialogs = Awaited<ReturnType<typeof unreadDialogs>>;
type RoundOptions = {
  early?: HistoryTask[];
  drain?: boolean;
  visitors: Visitor[];
  rotation: DiscussionRotation;
  available(chat: HistoryTask): boolean;
  availableHistory(): boolean;
  after: string | null;
  priority: Set<string>;
  retries?: ReadonlySet<string>;
  replay(checkpoint: () => Promise<void>): Promise<void>;
  saveHistory(id: string): Promise<void>;
  savePosition(id: string): Promise<void>;
  readPage(chat: HistoryTask, recentOnly?: boolean): Promise<HistoryPage[]>;
  nextRecent?(): HistoryTask | undefined;
  check(): void;
};

export async function readInRounds(dialogs: Dialogs, options: RoundOptions) {
  const { visitors, rotation, savePosition, readPage, check, available, availableHistory, after, priority, saveHistory } = options;
  const idOf = (task: HistoryTask) => 'lookup' in task ? task.lookup.chatId : utils.getPeerId(task.entity);
  const ordinary: HistoryTask[] = [...dialogs.pending, ...visitors.map(lookup => ({ lookup }))];
  const history = after ? rotateChats(ordinary, after, idOf) : ordinary;
  const ordered: HistoryTask[] = [...history,
    ...rotation.selected.map(id => dialogs.discussions.get(id)).filter(chat => chat !== undefined)];
  // Start the requested chats before an unrelated batch of deferred replies.
  const manual: HistoryTask[] = [], recent: HistoryTask[] = [], background: HistoryTask[] = [];
  let retries = 4;
  for (const task of ordered) {
    if (priority.has(idOf(task))) manual.push(task);
    else if (!task.discussion && retries && options.retries?.has(idOf(task))) {
      recent.push(task);
      retries--;
    }
    else if (task.discussion && (rotation.urgent.has(idOf(task)) || rotation.recent.includes(idOf(task)))) recent.push(task);
    else background.push(task);
  }
  const jumps = [...manual, ...(options.early ?? []), ...recent];
  const early = new Set(options.early);
  let pending: (HistoryTask | RoundOptions['replay'])[] = [...jumps, options.replay, ...background];
  // A handful of busy discussions can spend the entire thread budget.
  // Keep the first priority jump, then serve the actual rotation head.
  const first = jumps.findIndex(task => task.discussion);
  if (first >= 0 && jumps.slice(first + 1).some(task => task.discussion)) {
    const head = pending.findIndex(task => typeof task !== 'function' && task.discussion && idOf(task) === rotation.head);
    if (head > first + 1) pending.splice(first + 1, 0, ...pending.splice(head, 1));
  }
  let lastHistory = '';
  let firstRound = true;
  let failure;
  async function checkpoint() {
    const refresh = options.nextRecent?.();
    if (!refresh) return;
    try {
      await readPage(refresh, true);
    } catch (error) {
      const classified = safeError(error);
      if (classified.code === 'RESOURCE_EXHAUSTED') throw classified;
      check();
      failure ??= classified;
    }
  }
  // A large backlog gets one page per round, as do quieter peers.
  while (pending.length) {
    const next: HistoryPage[] = [];
    for (const chat of pending) {
      // Give recent reads a checkpoint even when a sweep takes many minutes.
      // Never run a second writer in parallel or advance either rotation here.
      if (typeof chat === 'function' || !priority.has(idOf(chat))) await checkpoint();
      if (typeof chat === 'function') {
        await chat(checkpoint);
        continue;
      }
      if (chat.discussion && !early.has(chat) && !rotation.takePage(idOf(chat))) continue;
      if (!available(chat)) {
        if (chat.discussion) rotation.postpone();
        continue;
      }
      if (firstRound && !chat.discussion) lastHistory = idOf(chat);
      try {
        const more = await readPage(chat);
        if (!early.has(chat) || (firstRound && options.drain)) next.push(...more);
      } catch (error) {
        const classified = safeError(error);
        if (classified.code === 'RESOURCE_EXHAUSTED') throw classified;
        check();
        failure ??= classified;
      }
      if (firstRound && chat.discussion && (rotation.head === idOf(chat) || rotation.rotating.has(idOf(chat)))) {
        await savePosition(idOf(chat));
      }
    }
    if (firstRound && lastHistory && !availableHistory()) await saveHistory(lastHistory);
    firstRound = false;
    pending = next;
  }
  if (failure) throw failure;
}
