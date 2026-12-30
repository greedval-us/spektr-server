/** @import { Api } from 'teleproto' */
import { AsyncLocalStorage } from 'node:async_hooks';
import { TelegramClient, utils } from 'teleproto';
import { telegramRpc } from '../config/telegram.js';
import { tagPeerFailure } from './rpc-peer.ts';
import { readKey } from './shared-read-policy.ts';
import { PendingReads } from './pending-reads.ts';

export class ScheduledTelegramClient extends TelegramClient {
  /** @type {import('./types.ts').ScheduleRequest | undefined} */
  scheduleRequest;
  /** @type {(() => void) | undefined} */
  onSharedRead;
  /** @type {import('./types.ts').TelegramConnection['onPageRead']} */
  onPageRead;
  #reads = new PendingReads(() => this.onSharedRead?.());
  /** @type {AsyncLocalStorage<import('./pending-reads.ts').ReadContext>} */
  #context = new AsyncLocalStorage();

  // Teleproto's getMessages issues its own invoke calls without forwarding options.
  // Scope the check to this read, leaving concurrent account operations independent.
  /** @template T @param {() => void} check @param {() => T} run @param {import('./types.ts').PrioritySource} [priority] @param {AbortSignal} [signal] */
  withDispatchCheck(check, run, priority = 'background', signal) {
    return this.#context.run({ check, priority, signal }, run);
  }

  /** @override
   * @template {Api.AnyRequest} R
   * @param {R} request @param {number} [dcId] @param {Api.ApiCallOptions} [options]
   * @returns {Promise<R['__response']>} */
  async invoke(request, dcId, options) {
    if (!this.scheduleRequest) return super.invoke(request, dcId, options);
    const context = this.#context.getStore();
    const explicit = options?.abortSignal;
    const cancelled = explicit && context?.signal
      ? AbortSignal.any([explicit, context.signal]) : explicit ?? context?.signal;
    cancelled?.throwIfAborted();
    // Entity resolution can itself use invoke. Resolve before taking the
    // account's slot so an inner request cannot wait for its own caller.
    await request.resolve(this, utils);
    cancelled?.throwIfAborted();
    const timeout = options?.timeout ?? telegramRpc.timeout;
    const key = readKey(request, dcId ?? options?.dcId, timeout);
    /** @param {AbortSignal} signal */
    const send = async signal => {
      try {
        const value = await super.invoke(request, dcId, { ...options, ...telegramRpc, abortSignal: signal, timeout });
        if (key && (request.className === 'messages.GetHistory' || request.className === 'messages.GetReplies') &&
            value && typeof value === 'object' && 'messages' in value && Array.isArray(value.messages)) {
          this.onPageRead?.(key, value.messages);
        }
        return value;
      } catch (error) {
        tagPeerFailure(this, request, error);
        throw error;
      }
    };
    if (key) return this.#reads.read(key, this.scheduleRequest, request.className, send, cancelled, context);
    return this.scheduleRequest(send, cancelled, request.className, context?.check, context?.priority);
  }
}
