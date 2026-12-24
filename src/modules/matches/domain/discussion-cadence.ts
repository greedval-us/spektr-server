type Entry = { version: string; until: number; empty: number };

// Per connection. Never suppress a change, manual request or unfinished page.
export class DiscussionCadence {
  readonly #entries = new Map<string, Entry>();
  readonly #now: () => number;

  constructor(now = Date.now) { this.#now = now; }

  complete(id: string, count: number, version?: string) {
    if (!version) return this.invalidate(id);
    const previous = this.#entries.get(id);
    const empty = count ? 0 : (previous?.version === version ? previous.empty : 0) + 1;
    const seconds = count >= 80 ? 15 : count >= 20 ? 60 : count ? 120 :
      empty >= 4 ? 900 : empty >= 2 ? 600 : 300;
    this.#entries.set(id, { version, empty, until: this.#now() + seconds * 1000 });
  }

  skip(id: string, version?: string) {
    const entry = this.#entries.get(id);
    return !!entry && version === entry.version && this.#now() < entry.until;
  }

  invalidate(id: string) { this.#entries.delete(id); }

  retain(ids: ReadonlyMap<string, unknown>) {
    for (const id of this.#entries.keys()) if (!ids.has(id)) this.invalidate(id);
  }
}
