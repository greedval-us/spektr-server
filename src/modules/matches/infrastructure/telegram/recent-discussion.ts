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
  const { client, request, store, isActive, budget } = options;
  const limit = discussionSchedule.commentsPerPage;
  const observed = progress.beginRecent(channelId, groupId, cursor);
  const saved = state.recent;
  let floor = Math.max(cursor, saved?.floor ?? observed);
  let top = Math.max(floor, saved?.top ?? 0);
  let before = saved?.before ?? 0;
  if (before && before <= floor + 1) { floor = top; before = 0; }

  async function read(after: number, offsetId = 0) {
    const rows = await request(() => client.getMessages(peer, {
      minId: after, limit, ...(offsetId && { offsetId }),
    }), 'messages.GetHistory');
    const page = rows.filter(m => m.id > after && (!offsetId || m.id < offsetId)).reverse();
    if (!isActive()) return;
    const delivered = page.length ? await processGroupPage(options, { page, after, peer, start, linked }) : undefined;
    if (page.length && !delivered) return;
    const first = page[0];
    const next = first && first.id > after + 1 && first.date >= start && page.length === limit ? first.id : 0;
    return { next, head: page.at(-1), date: delivered?.latestCommentDate };
  }

  const newest = await read(top);
  if (!newest || !isActive()) return;
  const head = newest.head;
  // While an older range is open a second overflow is replayed from the
  // frozen top. A short newest page can safely extend that top.
  if (!before || !newest.next) {
    top = head?.id ?? top;
    before ||= newest.next;
  }
  for (let i = 1; before && i < discussionSchedule.recentPages; i++) {
    if (budget && !budget.available(true)) break;
    const result = await read(floor, before);
    if (!result || !isActive()) return;
    before = result.next;
  }
  if (!before) floor = top;
  if (top > cursor && (!saved || saved.before !== before || saved.top !== top || saved.floor !== floor)) {
    await store.saveRecent?.(key, { floor, top, before });
  }
  progress.recent(channelId, groupId, head?.id ?? top, head?.date ?? 0,
    newest.date ? Math.max(0, Math.floor(Date.now() / 1000) - newest.date) : undefined);
}
