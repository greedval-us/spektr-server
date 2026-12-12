import { failure } from '../errors.js';
import { requireAccountName } from '../request-validation.js';

function busy() {
  return Object.assign(failure('FAILED_PRECONDITION'), { participationReason: 'session_busy' });
}

// Never queue a command implicitly. The session or its revision could have
// changed by the time a previous operation completes.
export class SessionOperations {
  #active = new Map();
  #filesFor;

  constructor(filesFor) { this.#filesFor = filesFor; }

  #reuse(previous, kind, revision) {
    if (kind !== previous.kind) throw busy();
    if (kind === 'create') throw failure('ALREADY_EXISTS');
    if (kind === 'remove' && previous.revision !== revision) throw failure('ABORTED');
    if (kind === 'connect' || kind === 'remove') return previous.work;
    throw busy();
  }

  run(accountName, kind, perform, revision) {
    requireAccountName(accountName);
    const previous = this.#active.get(accountName);
    if (previous) return this.#reuse(previous, kind, revision);
    const work = this.#execute(accountName, kind, perform).finally(() => this.#active.delete(accountName));
    this.#active.set(accountName, { kind, revision, work });
    return work;
  }

  async #execute(accountName, kind, perform) {
    const files = this.#filesFor(accountName);
    const removing = await files.pendingRemoval();
    if (removing && kind !== 'remove') throw busy();
    return perform(files, removing);
  }
}
