import { utils, type Api } from 'teleproto';
import { RecentRanges } from '../../domain/recent-ranges.ts';
import { CursorGuard } from '../../domain/cursor-guard.ts';
import { discussionSchedule } from '../../../../config/telegram.js';
import type { DiscussionState, DiscussionKey } from '../../ports/history.ts';
import type { DiscussionProgress } from '../../domain/discussion-progress.ts';
import type { DiscussionOptions, GroupPage, LinkedGroup } from './types.ts';
import { processGroupPage } from './discussion-page.js';

type Context = Pick<GroupPage, 'peer' | 'start'> & {
  key: DiscussionKey; state: DiscussionState; linked: LinkedGroup; cursor: number;
};

// The newest window never acknowledges chronological history. Persist a bounded
// reverse walk separately so a busy head cannot keep moving the goalposts.
export async function collectRecent(options: DiscussionOptions, progress: DiscussionProgress,
  { key, state, linked, peer, start, cursor }: Context) {
  const { channelId, groupId } = key;
  const { client, store, isActive, budget } = options;
  const limit = discussionSchedule.commentsPerPage;
  const observed = progress.beginRecent(channelId, groupId, cursor);
  const saved = state.recent;
  const ranges = new RecentRanges(cursor,saved,observed);
  const guard = new CursorGuard<Api.Message>(start,m => !!m.peerId && utils.getPeerId(m.peerId) === groupId);

  async function read(after: number, offsetId = 0) {
    const scoped = options.forWork?.(offsetId ? 'recovery' : 'fresh');
    const reader = scoped ? { ...options, ...scoped } : options;
    const rows = await reader.request(() => client.getMessages(peer, {
      minId: after, limit, ...(offsetId && { offsetId }),
    }), 'messages.GetHistory');
    guard.page([...rows].reverse(),0);
    const page = rows.filter(m => m.id > after && (!offsetId || m.id < offsetId)).reverse();
    if (!isActive()) return;
    const delivered = page.length ? await processGroupPage(reader, { page, after, peer, start, linked }) : undefined;
    if (page.length && !delivered) return;
    const first = page[0];
    const next = first && first.id > after + 1 && first.date >= start && page.length === limit ? first.id : 0;
    return { next, page, delivered };
  }

  const newest = await read(ranges.top);
  if (!newest || !isActive()) return;
  const head = newest.page.at(-1);
  ranges.newest(head?.id ?? ranges.top, newest.next);
  const pages = budget?.recentLimit(options.recentOnly) ?? discussionSchedule.recentPages;
  for (let i = 1; ranges.first && i < pages; i++) {
    if (budget && !(options.recentOnly ? budget.canRefresh : budget.available(true))) break;
    const result = await read(ranges.first.floor, ranges.first.before);
    if (!result || !isActive()) return;
    // An empty response does not prove the older interval is exhausted.
    // A later retry or the independent history cursor can still cover it.
    if (!result.page.length) break;
    ranges.consume(result.next);
  }
  const next = ranges.snapshot();
  if (next.top > cursor && (saved?.before !== next.before || saved.top !== next.top || saved.floor !== next.floor)) {
    await store.saveRecent?.(key, next, saved ?? null);
  }
  const date = newest.delivered?.latestCommentDate;
  progress.recent(channelId, groupId, head?.id ?? ranges.top, head?.date ?? 0,
    date ? Math.max(0, Math.floor(Date.now() / 1000) - date) : undefined);
  if (options.recentOnly) options.onRecentGroup?.(newest.page.length);
  return { ...newest, topId: next.top };
}
