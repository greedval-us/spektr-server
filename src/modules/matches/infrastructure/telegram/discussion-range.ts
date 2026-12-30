import { utils, type Api } from 'teleproto';
import { discussionSchedule } from '../../../../config/telegram.js';
import { probeBoundary } from '../../domain/boundary-probe.ts';
import { CursorGuard } from '../../domain/cursor-guard.ts';
import { BoundaryRegistry } from '../../domain/boundary-registry.ts';
import type { DiscussionOptions } from './types.ts';
import type { collectRecent } from './recent-discussion.ts';

type Range = {
  peer: Api.TypeInputPeer; groupId: string; start: number; cursor: number;
  thread?: { id: number; date: number }; top?: number | undefined;
  newest?: Awaited<ReturnType<typeof collectRecent>>;
  firstPage?: Api.Message[] | undefined;
};

// Date lookups are hints. A failed lookup never turns an old page into progress.
export async function readDiscussionRange(options: DiscussionOptions,
  { peer, groupId, start, cursor, thread, top, newest, firstPage }: Range) {
  const { client, request, budget, channel } = options;
  const channelId = utils.getPeerId(channel);
  const scope = (options.boundaries ?? new BoundaryRegistry('')).scope(
    ['discussion',channelId,groupId,thread?.id ?? 0].join(':'), start, cursor);
  const limit = discussionSchedule.commentsPerPage;
  const method = thread ? 'messages.GetReplies' : 'messages.GetHistory';
  const topic = thread ? { replyTo: thread.id } : {};
  const guard = new CursorGuard<Api.Message>(start, m => !!m.peerId && utils.getPeerId(m.peerId) === groupId);
  const deferred = (held: NonNullable<typeof scope.paused>) => {
    if (!thread) budget?.postpone(channelId);
    if (!thread) options.sweep?.progress.blocked(channelId,groupId,cursor,held.reason,held.retryAt);
    return undefined;
  };
  if (scope.paused) return deferred(scope.paused);
  const shared = options.sweep?.sharedPages?.get(groupId);
  const group = options.sweep?.links.get(channelId)?.linked.group;
  if (shared && !thread && !options.hinted && !scope.retry && options.localProgress &&
      group && !group.left && !group.min && !group.noforwards && !group.bannedRights?.viewMessages &&
      !channel.noforwards && shared.expires > performance.now() && cursor > 0 && cursor >= shared.after) {
    const page = shared.page.filter(m => m.id > cursor);
    if (page.length && page.length < limit && page.at(-1)!.id >= (top ?? 0)) {
      guard.page(page, cursor);
      options.onCacheHit?.();
      return { page, after: cursor, resolve: scope.resolve };
    }
  }
  // Only reuse this call's completed, guarded page when every ID from
  // the durable cursor is accounted for. Never infer coverage from recent_top.
  if (!thread && cursor && newest?.delivered && newest.page.length < limit &&
      newest.delivered.cursor - cursor === newest.page.length) {
    options.onCacheHit?.();
    return { page: newest.page, after: cursor, resolve: scope.resolve, delivered: newest.delivered };
  }
  const seek = (offsetDate: number, count: number) =>
    request(() => client.getMessages(peer, { ...topic, offsetDate, limit: count }), method);
  const read = async (after: number) => {
    const page = await request(() => client.getMessages(peer, { ...topic, reverse: true, minId: after, limit }), method);
    // Reverse GetHistory can backfill the tail with older overlapping IDs.
    guard.page(page, 0);
    return page.filter(m => m.id > after);
  };
  let after = cursor;
  if (!cursor && (!thread || thread.date < start)) {
    const [prior] = await seek(start, 1);
    if (prior && !guard.rejection(prior, cursor)) after = prior.id;
  }
  let page;
  if (firstPage && after === cursor && !thread && !scope.retry) {
    guard.page(firstPage, 0);
    page = firstPage.filter(m => m.id > after);
    options.onCacheHit?.();
  } else page = await read(after);
  if (page.length === limit && page.every(m => m.date < start)) {
    const last = page.at(-1)!.id;
    const window = await seek(start, 8);
    const anchor = window.find(m => !guard.rejection(m,last-1));
    if (anchor) after = anchor.id;
    else {
      const result = await probeBoundary(guard,scope,last,top ?? 0, async offsetId => {
        const [row] = await request(() => client.getMessages(peer, { ...topic, offsetId, limit: 1 }), method);
        return row;
      });
      if (!result.anchor) return deferred(await scope.defer(guard.rejection(window[0],last) ?? 'no_progress',result.upper));
      after = result.anchor;
    }
    page = await read(after);
  }
  if (!page.length && (!thread || scope.retry) && top && after < top) {
    return deferred(await scope.defer('empty_page',scope.upper));
  }
  // Resolve only after the caller has committed the corresponding writes and position.
  return { page, after, resolve: scope.resolve };
}
