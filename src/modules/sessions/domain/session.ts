import type { SessionHealth } from './session-health.ts';

export type SessionIdentity = Readonly<{ accountName: string; userId: string }>;

export interface SessionTransport {
  readonly connected: boolean | undefined;
  readonly updates: { authorizationError?: unknown };
  destroy(): Promise<unknown> | void;
}

type Lifecycle =
  | { phase: 'connecting' }
  | { phase: 'active'; userId: string }
  | { phase: 'closing' | 'closed'; userId: string | undefined; closing: Promise<void> };

export class SessionEntry {
  health?: SessionHealth;
  readonly name: string;
  readonly keyId: string;
  readonly client: SessionTransport;
  readonly verified = Promise.withResolvers<boolean>();
  readonly cancel = Promise.withResolvers<void>();
  readonly closed = new AbortController();
  readonly ready = Promise.withResolvers<SessionIdentity>();
  keyLock?: Promise<null | (() => Promise<void> | void)>;
  reader?: { stop(): Promise<void> | void; wake(): void };
  #state: Lifecycle = { phase: 'connecting' };

  constructor(name: string, keyId: string, client: SessionTransport) {
    this.name = name;
    this.keyId = keyId;
    this.client = client;
  }

  get phase() { return this.#state.phase; }
  get userId() { return 'userId' in this.#state ? this.#state.userId : undefined; }
  get closing() { return 'closing' in this.#state ? this.#state.closing : undefined; }

  identify(userId: string) {
    if (this.phase !== 'connecting') throw new Error('Session identity already settled.');
    this.#state = { phase: 'active', userId };
  }

  close(reason: Error, dispose: () => Promise<void>) {
    if (this.closing) return this.closing;
    const userId = this.userId;
    const closing = Promise.resolve().then(dispose).finally(() => {
      this.#state = { phase: 'closed', closing, userId };
    });
    // Cancellation can synchronously trigger another close request.
    this.#state = { phase: 'closing', closing, userId };
    this.closed.abort(reason);
    this.verified.resolve(false);
    this.cancel.resolve();
    return closing;
  }
}
