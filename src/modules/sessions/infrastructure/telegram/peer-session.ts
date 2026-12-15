import type { TelegramClient } from 'teleproto';
import { StringSession } from 'teleproto/sessions';

// Teleproto already indexes users and chats on every RPC and update. Keep one
// bounded ID index instead of StringSession's additional unbounded contact rows.
export class PeerSession extends StringSession {
  #peers: TelegramClient['entityCache'] | undefined;

  attach(client: TelegramClient) {
    if (client.session !== this || this.#peers) throw new Error('Unexpected Telegram session binding.');
    this.#peers = client.entityCache;
    client.onDestroy(() => {
      this.#peers?.clear();
      this.#peers = undefined;
    });
  }

  override processEntities(result: unknown) {
    // The built-in cache handles vectors, chats, users and user, but misses
    // singular chat/channel fields (e.g. an invitation preview).
    if (!this.#peers || !result || typeof result !== 'object') return;
    if ('chat' in result && result.chat) this.#peers.add([result.chat]);
    if ('channel' in result && result.channel) this.#peers.add([result.channel]);
  }
}
