// Compact singleton readings and postings are the common case for names,
// numbers and out-of-dictionary words. Only allocate sets for collisions.
type Readings = string | readonly string[];

export class LemmaBindings {
  readonly #forms: Readings[] = [];
  readonly #anchors = new Map<string, number | Set<number>>();

  get empty() { return this.#anchors.size === 0; }

  set(id: number, forms: readonly string[], anchor: boolean) {
    const old = this.#forms[id];
    if (anchor && old !== undefined) {
      if (typeof old === 'string') this.#remove(old, id);
      else for (const lemma of old) this.#remove(lemma, id);
    }
    this.#forms[id] = forms.length === 1 ? forms[0]! : forms;
    if (anchor) this.link(id);
  }

  #remove(lemma: string, id: number) {
    const ids = this.#anchors.get(lemma);
    if (ids instanceof Set) {
      ids.delete(id);
      if (ids.size === 1) this.#anchors.set(lemma, ids.values().next().value!);
    } else this.#anchors.delete(lemma);
  }

  link(id: number) {
    const forms = this.#forms[id]!;
    if (typeof forms === 'string') this.#insert(forms, id);
    else for (const lemma of forms) this.#insert(lemma, id);
  }

  #insert(lemma: string, id: number) {
    const ids = this.#anchors.get(lemma);
    if (ids === undefined) this.#anchors.set(lemma, id);
    else if (typeof ids === 'number') this.#anchors.set(lemma, new Set([ids, id]));
    else ids.add(id);
  }

  matches(id: number, lemmas: readonly string[]) {
    const forms = this.#forms[id]!;
    return typeof forms === 'string' ? lemmas.includes(forms) : forms.some(form => lemmas.includes(form));
  }

  // A single ambiguous word can reach the same anchor via several readings.
  *candidates(lemmas: readonly string[]) {
    for (let i = 0; i < lemmas.length; i++) {
      const ids = this.#anchors.get(lemmas[i]!);
      if (ids === undefined) continue;
      if (typeof ids === 'number') {
        if (!i || this.#first(ids, lemmas, i)) yield ids;
      } else {
        for (const id of ids) if (!i || this.#first(id, lemmas, i)) yield id;
      }
    }
  }

  #first(id: number, lemmas: readonly string[], i: number) {
    const forms = this.#forms[id]!;
    if (typeof forms === 'string') return true;
    for (let j = 0; j < i; j++) if (forms.includes(lemmas[j]!)) return false;
    return true;
  }
}
