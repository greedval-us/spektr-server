import type { SupervisionConfig } from '../../../config/supervision.ts';
import { errorCode, failure } from '../../../errors.js';

type State = 'connecting' | 'online' | 'recovering' | 'login_required' | 'error';
export class Recovery {
  state: State = 'connecting';
  due = Infinity;
  #failures = 0;
  #blockedUntil = 0;
  #config;

  constructor(config: SupervisionConfig) { this.#config = config; }

  begin(now: number) {
    if (this.#blockedUntil > now) throw failure('RESOURCE_EXHAUSTED');
    this.state = 'connecting';
    this.due = Infinity;
  }

  online(now: number) {
    this.state = 'online';
    this.due = now + this.#config.probeMs;
    this.#failures = 0;
  }

  failed(now: number, error?: unknown) {
    if (error && typeof error === 'object' && 'authorizationRequired' in error && error.authorizationRequired) {
      return this.block('login_required');
    }
    if (errorCode(error) === 'FAILED_PRECONDITION' && !(error && typeof error === 'object' &&
        'participationReason' in error && error.participationReason === 'session_busy')) return this.block('error');
    if (['ALREADY_EXISTS', 'INVALID_ARGUMENT', 'NOT_FOUND'].includes(errorCode(error) ?? '')) return this.block('error');
    const delays = this.#config.retryMs;
    const delay = delays[Math.min(this.#failures++, delays.length - 1)] ?? this.#config.probeMs;
    if (error && typeof error === 'object' && 'retryAfterSeconds' in error &&
        typeof error.retryAfterSeconds === 'number' && Number.isFinite(error.retryAfterSeconds)) {
      this.#blockedUntil = now + error.retryAfterSeconds * 1000;
    }
    this.due = Math.max(this.#blockedUntil, now + delay);
    this.state = 'recovering';
  }

  block(state: 'login_required' | 'error') {
    this.state = state;
    this.due = Infinity;
  }

  status() {
    return { connectionState: this.state,
      ...(this.state === 'recovering' && { reconnectAt: new Date(this.due).toISOString() }) };
  }
}
