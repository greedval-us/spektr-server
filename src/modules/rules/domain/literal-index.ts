import type { CompiledRule, RuleHits } from './rule.ts';

// In sorted order every key only contributes the suffix it doesn't share
// with its predecessor. Allocate the exact number of trie nodes once.
function stateCount(sorted: CompiledRule[]) {
  let count = 1;
  let previous = '';
  for (const { key } of sorted) {
    let shared = 0;
    while (shared < key.length && key[shared] === previous[shared]) shared++;
    count += key.length - shared;
    previous = key;
  }
  return count;
}

// Breadth-first Aho–Corasick. Children occupy consecutive state numbers
// sorted by UTF-16 unit. The edge position is also its target state.
export class LiteralIndex {
  readonly #sorted: CompiledRule[];
  readonly #first: Uint32Array;
  readonly #unit: Uint16Array;
  readonly #terminal: Uint32Array;
  readonly #suffix: Uint32Array;
  readonly #output: Uint32Array;

  constructor(entries: CompiledRule[]) {
    this.#sorted = entries.toSorted((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    const size = stateCount(this.#sorted);
    this.#first = new Uint32Array(size + 1);
    this.#unit = new Uint16Array(size);
    this.#terminal = new Uint32Array(size);
    this.#suffix = new Uint32Array(size);
    this.#output = new Uint32Array(size);
    this.#build();
    for (let parent = 1; parent < size; parent++) {
      for (let child = this.#first[parent]!; child < this.#first[parent + 1]!; child++) {
        const link = this.#advance(this.#suffix[parent]!, this.#unit[child]!);
        this.#suffix[child] = link;
        this.#output[child] = this.#terminal[link] ? link : this.#output[link]!;
      }
    }
  }

  #build() {
    let state = 0;
    let target = 1;
    let ranges = [0, this.#sorted.length];
    for (let depth = 0; ranges.length; depth++) {
      const next = [];
      for (let i = 0; i < ranges.length; i += 2) {
        let row = ranges[i]!;
        const limit = ranges[i + 1]!;
        this.#first[state] = target;
        // Equal keys from different collections are adjacent and share a terminal.
        if (row < limit && this.#sorted[row]!.key.length === depth) {
          this.#terminal[state] = row + 1;
          while (row < limit && this.#sorted[row]!.key.length === depth) row++;
        }
        while (row < limit) {
          const first = row;
          const unit = this.#sorted[row++]!.key.charCodeAt(depth);
          while (row < limit && this.#sorted[row]!.key.charCodeAt(depth) === unit) row++;
          this.#unit[target++] = unit;
          next.push(first, row);
        }
        state++;
      }
      ranges = next;
    }
    this.#first[state] = target;
  }

  #advance(state: number, unit: number) {
    for (;;) {
      let lo = this.#first[state]!;
      let hi = this.#first[state + 1]!;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        const label = this.#unit[mid]!;
        if (unit === label) return mid;
        if (unit < label) hi = mid;
        else lo = mid + 1;
      }
      if (!state) return 0;
      state = this.#suffix[state]!;
    }
  }

  search(body: string, hits: RuleHits) {
    let state = 0;
    for (let i = 0; i < body.length; i++) {
      state = this.#advance(state, body.charCodeAt(i));
      let match = this.#terminal[state] ? state : this.#output[state]!;
      while (match) {
        let row = this.#terminal[match]! - 1;
        const key = this.#sorted[row]!.key;
        do {
          const entry = this.#sorted[row++]!;
          if (!hits.has(entry)) hits.set(entry, { start: i + 1 - key.length, end: i + 1 });
        } while (this.#sorted[row]?.key === key);
        match = this.#output[match]!;
      }
    }
  }
}
