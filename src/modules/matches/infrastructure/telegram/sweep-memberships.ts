import { utils, type Api } from 'teleproto';
import type { Invoke } from '../../../../telegram/types.ts';
import { joinedAt } from './history-membership.js';

// The retry pass and the timeline use the very same entity from GetDialogs.
// Never reuse a membership check for a replacement entity or a later sweep.
export class SweepMemberships {
  readonly #dates = new WeakMap<Api.Channel | Api.Chat, number | null>();

  async since(entity: Api.Channel | Api.Chat, invoke: Invoke) {
    const known = this.#dates.get(entity);
    if (known !== undefined) return known;
    const date = await joinedAt(entity, utils.getInputPeer(entity), invoke);
    this.#dates.set(entity, date);
    return date;
  }
}
