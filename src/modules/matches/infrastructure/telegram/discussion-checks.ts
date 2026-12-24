import { discussionSchedule } from '../../../../config/telegram.js';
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

  visited(id: string) { this.#available.add(id); }

  invalidate(id: string) {
    this.#cache.links.delete(id);
    this.#cadence.invalidate(id);
  }

  refreshes({ progress, sampled }: DiscussionSweep, dialogs: Dialogs, budget: SweepBudget,
    signals = new Set<string>(), immediate: readonly string[] = []) {
    // A later event can arrive for a quiet peer or one visited earlier in this sweep.
    this.#available = new Set([...this.#all.keys()].filter(id => !immediate.includes(id)));
    const queue = this.#planner.queue(this.#available, signals);
    let extra = discussionSchedule.recentChannels;
    let remaining = discussionSchedule.recentChannels;
    const interval = () => progress.nextCheckMs() ?? discussionSchedule.recentIntervalMs;
    let next = performance.now() + interval();
    return () => {
      if (!budget.available(true)) return;
      const urgent = extra && queue();
      if (urgent) {
        extra--;
        sampled.delete(urgent);
        return this.#all.get(urgent);
      }
      if (!remaining || !sampled.size || performance.now() < next) return;
      next = performance.now() + interval();
      const id = progress.waiting().find(id => sampled.has(id) && progress.due(id));
      if (!id) return;
      remaining--;
      sampled.delete(id);
      return dialogs.discussions.get(id);
    };
  }
}
