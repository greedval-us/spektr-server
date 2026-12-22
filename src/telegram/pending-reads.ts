import { Api } from 'teleproto';
import { BinaryReader } from 'teleproto/extensions/BinaryReader';
import { currentPriority, priorityRank } from './request-priority.ts';
import type { PrioritySource, RequestPriority, ScheduleRequest } from './types.ts';

export type ReadContext = { check(): void; priority: PrioritySource; signal?: AbortSignal | undefined };
type Subscriber = {
  context: ReadContext | undefined;
  result: PromiseWithResolvers<unknown>;
  detach(): void;
};

export function readKey(request: Api.AnyRequest, dcId: number | undefined, timeout: number) {
  if (!(request instanceof Api.messages.GetDialogs || request instanceof Api.contacts.ResolveUsername ||
        (request instanceof Api.channels.GetChannels && request.id.length === 1) ||
        request instanceof Api.channels.GetFullChannel || request instanceof Api.messages.GetFullChat ||
        request instanceof Api.messages.GetDiscussionMessage)) return;
  return [dcId ?? 'home', timeout, request.getBytes().toString('base64')].join(':');
}

// iterDialogs initializes messages in place. Serialize only on contention,
// before any consumer can mutate the original. Never cache a completed page.
function responseProvider(value: unknown, subscribers: number) {
  if (subscribers < 2 || !(value instanceof Api.messages.Dialogs || value instanceof Api.messages.DialogsSlice)) {
    return () => value;
  }
  const page = value.getBytes();
  let remaining = subscribers;
  return (): unknown => {
    if (remaining-- === subscribers) return value;
    // BinaryReader exposes byte fields as mutable views of its input.
    return new BinaryReader(remaining ? Buffer.from(page) : page).tgReadObject();
  };
}

class SharedRead {
  readonly controller = new AbortController();
  readonly #subscribers = new Set<Subscriber>();

  priority = (): RequestPriority => {
    let best: RequestPriority = 'retry';
    for (const { context } of this.#subscribers) {
      const priority = currentPriority(context?.priority);
      if (priorityRank[priority] > priorityRank[best]) best = priority;
    }
    return best;
  };

  subscribe(signal: AbortSignal | undefined, context: ReadContext | undefined) {
    const result = Promise.withResolvers<unknown>();
    const subscriber = { context, result, detach: () => signal?.removeEventListener('abort', cancel) };
    const cancel = () => {
      this.#subscribers.delete(subscriber);
      result.reject(signal?.reason);
      if (!this.#subscribers.size) this.controller.abort();
    };
    this.#subscribers.add(subscriber);
    signal?.addEventListener('abort', cancel, { once: true });
    return result.promise;
  }

  // A paused scan must not cancel a card opened by a different caller.
  check = () => {
    for (const subscriber of this.#subscribers) {
      try { subscriber.context?.check(); }
      catch (error) {
        this.#subscribers.delete(subscriber);
        subscriber.detach();
        subscriber.result.reject(error);
      }
    }
    if (!this.#subscribers.size) this.controller.abort();
    this.controller.signal.throwIfAborted();
  };

  async run(schedule: ScheduleRequest, method: string, send: (signal: AbortSignal) => Promise<unknown>, release: () => void) {
    try {
      // Stop accepting subscribers as soon as the transport settles. Reporting
      // a failure or persisting a wait may keep the scheduler busy afterwards.
      const dispatch = async (signal: AbortSignal) => {
        try { return await send(signal); }
        finally { release(); }
      };
      const value = await schedule(dispatch, this.controller.signal, method, this.check, this.priority);
      this.check();
      const next = responseProvider(value, this.#subscribers.size);
      for (const { result } of this.#subscribers) result.resolve(next());
    } catch (error) {
      for (const { result } of this.#subscribers) result.reject(error);
    } finally {
      release();
      for (const subscriber of this.#subscribers) subscriber.detach();
      this.#subscribers.clear();
    }
  }
}

// One instance per connection. Never retain a settled response across reads.
export class PendingReads {
  readonly #pending = new Map<string, SharedRead>();
  readonly #onShared: () => void;

  constructor(onShared: () => void) { this.#onShared = onShared; }

  read<T>(key: string, schedule: ScheduleRequest, method: string, send: (signal: AbortSignal) => Promise<T>,
    signal: AbortSignal | undefined, context: ReadContext | undefined): Promise<T> {
    signal?.throwIfAborted();
    const current = this.#pending.get(key);
    // The serialized TL constructor and arguments in the key determine the response type.
    if (current && !current.controller.signal.aborted) {
      this.#onShared();
      return current.subscribe(signal, context) as Promise<T>;
    }
    const read = new SharedRead();
    this.#pending.set(key, read);
    const result = read.subscribe(signal, context);
    void read.run(schedule, method, send, () => {
      if (this.#pending.get(key) === read) this.#pending.delete(key);
    });
    return result as Promise<T>;
  }
}
