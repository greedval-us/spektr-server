import type { Api } from 'teleproto';
import type { FetchRoots, LoadRoot } from './types.ts';
import { DiscussionRootBatcher } from './discussion-root-batcher.ts';
import { pendingDiscussionCheck, verifyReplyRoot } from './discussion-lookup.js';

// Share in-flight lookups across live delivery and history replay for one account.
export class ReplyRootLoader {
  #batcher = new DiscussionRootBatcher<Api.Message>();
  #pending = new Map<string, ReturnType<typeof verifyReplyRoot>>();

  load(groupId: string, rootId: number, loadRoot?: LoadRoot, fetch?: FetchRoots) {
    const key = threadKey(groupId, rootId);
    const pending = this.#pending.get(key);
    if (pending) return pending;
    const load = loadRoot ? loadRoot(rootId) : fetch && this.#batcher.load(groupId, rootId, fetch);
    if (!load) return pendingDiscussionCheck;
    const work = Promise.resolve(load).then(root => verifyReplyRoot(root, rootId, groupId))
      .finally(() => this.#pending.delete(key));
    this.#pending.set(key, work);
    return work;
  }
}

export function threadKey(groupId: string, rootId: string | number) {
  return groupId + ':' + rootId;
}
