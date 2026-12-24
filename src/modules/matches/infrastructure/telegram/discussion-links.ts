import type { DiscussionSweep } from './types.ts';
import { createDiscussionResolver } from './discussion-origin.js';

// Share only the association, never previous root permissions or a protected post.
export class DiscussionLinks {
  readonly links: DiscussionSweep['links'] = new Map();
  #versions = new Map<string, string>();

  refresh(versions: Map<string, string>, requested: ReadonlySet<string>) {
    const stable = (id: string) => !requested.has(id) && versions.has(id) && versions.get(id) === this.#versions.get(id);
    for (const [id, cache] of this.links) {
      if (!stable(id) || !stable(cache.linked.groupId) || cache.expires <= performance.now()) {
        this.links.delete(id);
      } else {
        cache.resolve = createDiscussionResolver();
        cache.protectedPosts.clear();
      }
    }
    this.#versions = versions;
  }
}
