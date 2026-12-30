import type { DiscussionSweep } from './types.ts';
import { createDiscussionResolver } from './discussion-origin.js';

// Share only the association, never previous root permissions or a protected post.
export class DiscussionLinks {
  readonly links: DiscussionSweep['links'] = new Map();
  readonly probes: NonNullable<DiscussionSweep['probes']> = new Map();
  #versions = new Map<string, string>();

  refresh(versions: Map<string, string>, requested: ReadonlySet<string>) {
    const stable = (id: string) => !requested.has(id) && versions.has(id) && versions.get(id) === this.#versions.get(id);
    for (const [id, probe] of this.probes) {
      if (!stable(id) || requested.has(probe.groupId) || versions.has(probe.groupId) || probe.expires <= Date.now()) {
        this.probes.delete(id);
      }
    }
    for (const [id, cache] of this.links) {
      const expires = cache.stableUntil ?? cache.expires;
      if (!stable(id) || !stable(cache.linked.groupId) || expires <= performance.now()) {
        this.links.delete(id);
      } else {
        cache.expires = expires;
        cache.resolve = createDiscussionResolver();
        cache.protectedPosts.clear();
      }
    }
    this.#versions = versions;
  }
}
