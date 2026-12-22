import { randomUUID } from 'node:crypto';
import { rpcErrorName, safeError } from '../../../../telegram/group-errors.js';

const transientRpc = new Set(['RPC_CALL_FAIL', 'RPC_MCGET_FAIL', 'INTERNAL']);
const transport = new Set(['ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'EPIPE', 'ENETUNREACH',
  'EHOSTUNREACH', 'ETIMEDOUT', 'ENOTFOUND']);

function codeOf(error: unknown): unknown {
  return error && typeof error === 'object' && 'code' in error ? error.code : undefined;
}

function transientReason(error: unknown) {
  if (!error || typeof error !== 'object' || ('name' in error && error.name === 'AbortError')) return;
  const failure = safeError(error);
  if (failure.code === 'DEADLINE_EXCEEDED') return 'TIMEOUT';
  if (failure.code !== 'UNAVAILABLE') return;
  const name = rpcErrorName(error);
  if (name) return transientRpc.has(name) ? name : undefined;
  const code = codeOf(error) ?? ('cause' in error ? codeOf(error.cause) : undefined);
  if (typeof code === 'string' && transport.has(code)) return code;
}

type Stage = 'wait' | 'snapshot' | 'dialogs' | 'history' | 'discussion' | 'replies' | 'visitor';
type Failure = { stage: Stage; method: string; code: string; attempt: number };

export class SweepTrace {
  readonly id = randomUUID();
  stage: Stage = 'wait';
  readonly #completed = new Set<string>();
  readonly #failed = new Set<string>();
  readonly #rpc = new WeakMap<object, Omit<Failure, 'stage'>>();
  #first?: Failure;

  rpc(error: unknown, method: string, attempt: number) {
    if (error && typeof error === 'object') {
      this.#rpc.set(error, { method, attempt, code: transientReason(error) ?? safeError(error).code });
    }
  }

  completed(id: string) {
    if (!this.#failed.has(id)) this.#completed.add(id);
  }

  failed(error: unknown, id?: string) {
    if (id) {
      this.#completed.delete(id);
      this.#failed.add(id);
    }
    const rpc = error && typeof error === 'object' ? this.#rpc.get(error) : undefined;
    this.#first ??= { stage: this.stage, ...(rpc ?? { method: 'none', attempt: 1, code: safeError(error).code }) };
  }

  report(accountName: string, retryAt: number) {
    return { accountName, scanId: this.id, completedChats: this.#completed.size, retryAt, ...this.#first };
  }
}

// A retry wraps a single side-effect-free read, never processing or persistence.
export class SweepReads {
  readonly #trace: SweepTrace;
  readonly #pause: () => Promise<void>;

  constructor(trace: SweepTrace, pause: () => Promise<void> = async () => {}) {
    this.#trace = trace;
    this.#pause = pause;
  }

  async run<T>(method: string, read: (attempt: number) => Promise<T>, canRetry = () => true): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try { return await read(attempt); }
      catch (error) {
        if (attempt >= 2 || !transientReason(error) || !canRetry()) {
          this.#trace.rpc(error, method, attempt);
          throw error;
        }
        await this.#pause();
      }
    }
  }
}
