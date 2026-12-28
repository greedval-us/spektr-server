import { FreshCommentPlanner } from '../../domain/fresh-comment-planner.ts';
import { DiscussionCadence } from '../../domain/discussion-cadence.ts';
import type { DiscussionProgress } from '../../domain/discussion-progress.ts';
import type { SweepBudget } from '../../domain/sweep-budget.ts';
import type { IdleChecks } from '../../domain/idle-checks.ts';
import { DiscussionLinks } from './discussion-links.ts';
import { planChecks, type unreadDialogs } from './unread-dialogs.js';
import type { DiscussionSweep, HistoryOptions } from './types.ts';

type Dialogs = Awaited<ReturnType<typeof unreadDialogs>>;

// Owned by one reader. A new sweep inherits only the validated associations
// and quiet deadlines, never the previous sweep's list of sampled heads.
export class DiscussionChecks {
  readonly #cache = new DiscussionLinks();
  readonly #cadence = new DiscussionCadence();
  readonly #planner = new FreshCommentPlanner(this.#cadence);
  readonly due = () => this.#cadence.due();
  readonly delay = () => this.#cadence.delay();
  #available = new Set<string>();
  #all: Dialogs['discussions'] = new Map();
  #versions = new Map<string, string>();

  sweep(progress: DiscussionProgress): DiscussionSweep {
    return { progress, links: this.#cache.links, sampled: new Set() };
  }

  prepare(dialogs: Dialogs, requested: Set<string>, progress: DiscussionProgress,
    idleChecks: IdleChecks, health: HistoryOptions['health']) {
    const { versions, discussions } = dialogs;
    if (!dialogs.stalled) progress.retain(discussions);
    this.#all = new Map(discussions);
    this.#versions = versions;
    this.#cache.refresh(versions, requested);
    this.#cadence.retain(discussions);
    const idle = planChecks(dialogs, idleChecks, requested, health);
    for (const id of discussions.keys()) {
      if (requested.has(id) || progress.behind(id) || !this.#cadence.skip(id, versions.get(id))) continue;
      discussions.delete(id);
      health?.comments(id, 'current');
      idle.idleDiscussions++;
    }
    return idle;
  }

  complete(channel: string, group: string, count: number) {
    // IdleChecks already validates both sides of joined pairs.
    this.#cadence.complete(channel, count, this.#versions.has(group) ? undefined : this.#versions.get(channel));
  }

  visited(id: string, recovering = false) {
    if (recovering) this.#cadence.invalidate(id);
    this.#available.add(id);
  }

  invalidate(id: string) {
    this.#cache.links.delete(id);
    this.#cadence.invalidate(id);
  }

  refreshed(id: string, count: number) {
    // Sampling the head can reschedule another check. Only a completed
    // chronological read gets a version that permits skipping history.
    this.#cadence.complete(id, count);
    this.visited(id);
  }

  refreshes({ progress, sampled }: DiscussionSweep, budget: SweepBudget,
    signals = new Set<string>(), immediate: readonly string[] = []) {
    // A later event can arrive for a quiet peer or one visited earlier in this sweep.
    this.#available = new Set([...this.#all.keys()].filter(id => !immediate.includes(id)));
    const queue = this.#planner.queue(this.#available, signals,
      () => progress.waiting().filter(id => progress.due(id)));
    return () => {
      if (!budget.canRefresh) return;
      const id = queue();
      if (!id) return;
      // Re-admit only on success. A protected or inaccessible group cannot loop.
      this.#available.delete(id);
      sampled.delete(id);
      return this.#all.get(id);
    };
  }
}
