/** @import { Api } from 'teleproto' */
import { AsyncLocalStorage } from 'node:async_hooks';
import { TelegramClient, utils } from 'teleproto';
import { telegramRpc } from '../config/telegram.js';

export class ScheduledTelegramClient extends TelegramClient {
  /** @type {import('./types.ts').ScheduleRequest | undefined} */
  scheduleRequest;
  /** @type {AsyncLocalStorage<() => void>} */
  #dispatchCheck = new AsyncLocalStorage();

  // Teleproto's getMessages issues its own invoke calls without forwarding options.
  // Scope the check to this read, leaving concurrent account operations independent.
  /** @template T @param {() => void} check @param {() => T} run */
  withDispatchCheck(check, run) {
    return this.#dispatchCheck.run(check, run);
  }

  /** @override
   * @template {Api.AnyRequest} R
   * @param {R} request @param {number} [dcId] @param {Api.ApiCallOptions} [options]
   * @returns {Promise<R['__response']>} */
  async invoke(request, dcId, options) {
    if (!this.scheduleRequest) return super.invoke(request, dcId, options);
    options?.abortSignal?.throwIfAborted();
    // Entity resolution can itself use invoke. Resolve before taking the
    // account's slot so an inner request cannot wait for its own caller.
    await request.resolve(this, utils);
    return this.scheduleRequest(signal => super.invoke(request, dcId, {
      ...options, ...telegramRpc, abortSignal: signal, timeout: options?.timeout ?? telegramRpc.timeout,
    }), options?.abortSignal, request.className, this.#dispatchCheck.getStore());
  }
}
