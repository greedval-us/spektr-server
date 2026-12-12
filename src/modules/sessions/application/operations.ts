import type { SessionIdentity } from '../domain/session.ts';
import type { SessionStorage, SessionFiles, SessionStatus, RemovedSession } from '../ports/accounts.ts';
import { failure } from '../../../errors.js';
import { requireAccountName } from '../../../request-validation.js';

type Results = { create: SessionIdentity; connect: SessionIdentity; remove: RemovedSession; participate: SessionStatus };
type Command = keyof Results;
type Pending<K extends Command> = { kind: K; revision: string | undefined; work: Promise<Results[K]> };
type Action<K extends Command> = (files: SessionFiles, removing: boolean) => Promise<Results[K]>;

function busy() {
  return Object.assign(failure('FAILED_PRECONDITION'), { participationReason: 'session_busy' });
}

// Never queue a command implicitly. The session or its revision could have
// changed by the time a previous operation completes.
export class SessionOperations {
  #active = new Map<string, Pending<Command>>();
  #filesFor;

  constructor(filesFor: SessionStorage['filesFor']) { this.#filesFor = filesFor; }

  #reuse<K extends Command>(previous: Pending<Command>, kind: K, revision?: string): Promise<Results[K]> {
    if (kind !== previous.kind) throw busy();
    if (kind === 'create') throw failure('ALREADY_EXISTS');
    if (kind === 'remove' && previous.revision !== revision) throw failure('ABORTED');
    // The kind check above restores the result type erased in the heterogeneous map.
    if (kind === 'connect' || kind === 'remove') return previous.work as Promise<Results[K]>;
    throw busy();
  }

  run<K extends Command>(accountName: string, kind: K, perform: Action<K>, revision?: string): Promise<Results[K]> {
    requireAccountName(accountName);
    const previous = this.#active.get(accountName);
    if (previous) return this.#reuse(previous, kind, revision);
    const work = this.#execute(accountName, kind, perform).finally(() => this.#active.delete(accountName));
    this.#active.set(accountName, { kind, revision, work });
    return work;
  }

  async #execute<K extends Command>(accountName: string, kind: K, perform: Action<K>): Promise<Results[K]> {
    const files = this.#filesFor(accountName);
    const removing = await files.pendingRemoval();
    if (removing && kind !== 'remove') throw busy();
    return perform(files, removing);
  }
}
