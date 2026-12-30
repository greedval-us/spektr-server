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
  readonly deadline = (id: string, interval?: number) => this.#cadence.deadline(id, interval);
  #available = new Set<string>();
  #scheduled = new Set<string>();
  readonly #attempted = new Set<string>();
  #all: Dialogs['discussions'] = new Map();
  #versions = new Map<string, string>();
  #pollQuiet = false;
  #heads: ReadonlyMap<string, unknown> | undefined;

  sweep(progress: DiscussionProgress): DiscussionSweep {
    return { progress, links: this.#cache.links, probes: this.#cache.probes, sampled: new Set(), sharedPages: new Map() };
  }

  prepare(dialogs: Dialogs, requested: Set<string>, progress: DiscussionProgress,
    idleChecks: IdleChecks, health: HistoryOptions['health']) {
    const { versions, discussions } = dialogs;
    if (!dialogs.stalled) progress.retain(discussions);
    this.#all = new Map(discussions);
    for (const id of this.#attempted) if (!discussions.has(id)) this.#attempted.delete(id);
    this.#versions = versions;
    if (dialogs.stalled) this.#cache.probes.clear();
    for (const [id, probe] of this.#cache.probes) {
      if (!discussions.has(id) || dialogs.tops.has(probe.groupId) || dialogs.readable.has(probe.groupId)) {
        this.#cache.probes.delete(id);
      }
    }
    this.#cache.refresh(versions, requested);
    this.#cadence.retain(discussions);
    const capacity = health?.rpc?.admission?.();
    this.#pollQuiet = !!capacity && !capacity.slowing;
    // Prioritise sources without usable reply counters. The ordinary idle
    // schedule still verifies older threads that the latest post cannot cover.
    this.#heads = dialogs.discussionHeads;
    if (this.#pollQuiet) this.#cadence.shortenQuietWaits(this.#heads);
    const idle = planChecks(dialogs, idleChecks, this.#pollQuiet ? new Set([...requested, ...this.due()]) : requested, health);
    for (const id of discussions.keys()) {
      const linked = this.#cache.links.get(id)?.linked.groupId;
      const version = linked ? this.#pairVersion(id, linked) : versions.get(id);
      if (requested.has(id) || progress.behind(id) || !this.#cadence.skip(id, version)) continue;
      discussions.delete(id);
      health?.comments(id, 'current');
      idle.idleDiscussions++;
    }
    return idle;
  }

  #pairVersion(channel: string, group: string) {
    const feed = this.#versions.get(channel), linked = this.#versions.get(group);
    return feed && linked ? [feed, group, linked].join('|') : undefined;
  }

  complete(channel: string, group: string, count: number) {
    // Even after a non-empty page, the same member pair needs no second
    // poll before its deadline. Missing or changed link proofs cancel it.
    const version = this.#versions.has(group) ? this.#pairVersion(channel, group) : this.#versions.get(channel);
    this.#cadence.complete(channel, count, version, this.#pollQuiet && !this.#heads?.has(channel));
  }

  started(id: string) { this.#attempted.add(id); }

  visited(id: string, recovering = false) {
    this.#scheduled.add(id);
    if (recovering) this.#cadence.invalidate(id);
    this.#available.add(id);
  }

  invalidate(id: string) {
    this.#cache.probes.delete(id);
    this.#cache.links.delete(id);
    this.#cadence.invalidate(id);
  }

  refreshed(id: string, count: number) {
    // Sampling the head can reschedule another check. Only a completed
    // chronological read gets a version that permits skipping history.
    this.#cadence.complete(id, count, undefined, this.#pollQuiet && !this.#heads?.has(id));
    this.visited(id);
  }

  refreshes({ progress, sampled }: DiscussionSweep, budget: SweepBudget,
    signals = new Set<string>(), immediate: readonly string[] = [], selected: readonly string[] = []) {
    // A later event can arrive for a quiet peer or one visited earlier in this sweep.
    this.#available = new Set([...this.#all.keys()].filter(id => !immediate.includes(id)));
    this.#scheduled = new Set(selected);
    // During a cold start, reserve the pending first visits. Signals and
    // recovering heads still get through, as do ordinary timed rotation slots.
    const cold = [...this.#available].some(id => !this.#scheduled.has(id) && !this.#attempted.has(id));
    // A sweep itself can take many minutes. Stop suppressing due polls
    // on a slow sweep, without borrowing the extra slots reserved for hints.
    const resumePollsAt = Date.now() + 15 * 60_000;
    const queue = this.#planner.queue(this.#available, signals,
      () => progress.waiting().filter(id => progress.due(id)), Date.now,
      id => budget.canPoll && (Date.now() >= resumePollsAt ||
        (!this.#scheduled.has(id) && ((!cold && !this.#pollQuiet) || progress.behind(id)))));
    budget.prioritizeFresh(progress.summary().freshCommentSeconds ?? 0);
    return () => {
      // A deadline can become overdue while a long page is being delivered.
      if (!budget.canRefresh) budget.prioritizeFresh(this.#cadence.overdueSeconds());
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
