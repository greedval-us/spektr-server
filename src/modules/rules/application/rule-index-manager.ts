import { createCatalogIndex } from '../domain/index.js';
import type { MatchRules, Rule } from '../domain/rule.ts';

export type RuleAdditions = { baseRevision: string; revision: string; additions: Rule[] };
export interface RuleSource {
  loadRules(): Promise<Rule[] | null>;
  readRevision?(): Promise<string | null>;
  fallbackMatchRules?: MatchRules & { ruleCount: number };
}

type Refresh = { changes: RuleAdditions | undefined; work: Promise<void> };

export class RuleIndexManager {
  readonly #source: RuleSource;
  #index: ReturnType<typeof createCatalogIndex> | undefined;
  #loadedRevision: string | null | undefined;
  #tail = Promise.resolve();
  #queued: Refresh | undefined;

  constructor(source: RuleSource) {
    this.#source = source;
  }

  get revision() { return this.#loadedRevision; }

  get active() {
    return this.#index?.match ?? this.#source.fallbackMatchRules;
  }

  get ruleCount() {
    return this.#index?.ruleCount ?? this.#source.fallbackMatchRules?.ruleCount ?? 0;
  }

  refresh = (changes?: RuleAdditions): Promise<void> => {
    // Only coalesce reads which have not taken a snapshot yet. Concurrent
    // writers may commit in either order, so a shared read discards deltas.
    if (this.#queued) {
      this.#queued.changes = undefined;
      return this.#queued.work;
    }
    this.#tail = this.#tail.then(this.#reload, this.#reload);
    this.#queued = { changes, work: this.#tail };
    return this.#tail;
  };

  #reload = async () => {
    const changes = this.#queued?.changes;
    this.#queued = undefined;
    const { readRevision, loadRules } = this.#source;
    const revision = await readRevision?.();
    if (readRevision && revision === this.#loadedRevision) return;
    if (this.#index && changes && changes.baseRevision === this.#loadedRevision && changes.revision === revision) {
      this.#index.append(changes.additions);
      this.#loadedRevision = revision;
      return;
    }
    const stored = await loadRules();
    const next = stored === null ? undefined : createCatalogIndex(stored);
    // A concurrent commit may already be in these rows. An unstable snapshot
    // is usable for matching, but cannot be a base for incremental updates.
    this.#loadedRevision = next && readRevision && await readRevision() !== revision ? undefined : revision;
    this.#index = next;
  };
}
