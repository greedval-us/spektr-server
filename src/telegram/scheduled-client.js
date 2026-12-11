import { AsyncLocalStorage } from 'node:async_hooks';
import { TelegramClient, utils } from 'teleproto';
import { telegramRpc } from '../config/telegram.js';

export class ScheduledTelegramClient extends TelegramClient {
  #dispatchCheck = new AsyncLocalStorage();

  // Teleproto's getMessages issues its own invoke calls without forwarding options.
  // Scope the check to this read, leaving concurrent account operations independent.
  withDispatchCheck(check, run) {
    return this.#dispatchCheck.run(check, run);
  }

  async invoke(request, dcId, options) {
    if (!this.scheduleRequest) return super.invoke(request, dcId, options);
    // Entity resolution can itself use invoke. Resolve before taking the
    // account's slot so an inner request cannot wait for its own caller.
    await request.resolve(this, utils);
    return this.scheduleRequest(signal => super.invoke(request, dcId, {
      ...options, ...telegramRpc, signal, timeout: options?.timeout ?? telegramRpc.timeout,
    }), options?.signal, request.className, this.#dispatchCheck.getStore());
  }
}
