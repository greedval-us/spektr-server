import { Api, utils, type TelegramClient } from 'teleproto';
import { MessageBatcher } from './message-batcher.ts';
import { conversationAuthor } from './conversation-author.ts';

type AvatarSource = { id: number; message: Api.Message; chat: Api.Channel | Api.Chat };
type LoadSources = (ids: number[]) => Promise<AvatarSource[]>;

type Entry = {
  key: string;
  location: Api.InputPeerPhotoFileLocation;
  dcId: number;
  data?: Promise<string>;
  retryAt: number;
  observedAt: number;
};

type Observation = Entry | { key: ''; observedAt: number };

// Locations never cross the RPC boundary. Each live Telegram connection owns its own cache.
export class ConversationAvatars {
  private readonly sessions = new WeakMap<TelegramClient, Map<string, Observation>>();

  private readonly sources = new WeakMap<TelegramClient, MessageBatcher<AvatarSource>>();
  private readonly pending = new WeakMap<TelegramClient, Map<string, Promise<string>>>();

  async resolve(client: TelegramClient, chatId: string, sender: string, anchor: number, load: LoadSources) {
    const prefix = chatId + '/' + sender;
    const entry = this.sessions.get(client)?.get(prefix);
    if (entry && Date.now() - entry.observedAt < (entry.key ? 300000 : 60000)) return entry.key;
    const tasks = this.pending.get(client) ?? new Map<string, Promise<string>>();
    this.pending.set(client, tasks);
    let task = tasks.get(prefix);
    if (!task) {
      // Allow adjacent feed rows to arrive over separate RPCs before looking up their authors.
      const batch = this.sources.get(client) ?? new MessageBatcher<AvatarSource>(30);
      this.sources.set(client, batch);
      task = batch.load(chatId, anchor, load).then(source => {
        if (!source || conversationAuthor(source.message).senderId !== sender) return '';
        return this.register(client, source.chat, source.message, sender);
      }).finally(() => tasks.delete(prefix));
      tasks.set(prefix, task);
    }
    return task;
  }

  register(client: TelegramClient, chat: Api.Channel | Api.Chat, message: Api.Message, senderId: string) {
    const author = message.sender ?? (message.post ? chat : undefined);
    if (!(author instanceof Api.User || author instanceof Api.Channel || author instanceof Api.Chat) ||
        utils.getPeerId(author) !== senderId || (author instanceof Api.User && author.deleted)) return '';
    const photo = author.photo;
    const scope = utils.getPeerId(chat) + '/' + senderId;
    if (!(photo instanceof Api.UserProfilePhoto || photo instanceof Api.ChatPhoto)) {
      // A minimal peer may omit the photo. Only a full peer confirms its absence.
      if ('min' in author && author.min) this.sessions.get(client)?.delete(scope);
      else this.remember(client, scope, { key: '', observedAt: Date.now() });
      return '';
    }

    const key = senderId + '/' + photo.photoId;
    let entry = this.sessions.get(client)?.get(scope);
    if (entry?.key !== key) {
      let peer: Api.TypeInputPeer;
      try {
        peer = utils.getInputPeer(author);
      } catch {
        // Telegram can supply a minimal sender whose identity is valid only through the message.
        if (author instanceof Api.Chat) return '';
        const context = { peer: utils.getInputPeer(chat), msgId: message.id };
        peer = author instanceof Api.User
          ? new Api.InputPeerUserFromMessage({ ...context, userId: author.id })
          : new Api.InputPeerChannelFromMessage({ ...context, channelId: author.id });
      }
      const location = new Api.InputPeerPhotoFileLocation({ peer, photoId: photo.photoId, big: false });
      entry = { key, location, dcId: photo.dcId, retryAt: 0, observedAt: Date.now() };
    }
    entry.observedAt = Date.now();
    this.remember(client, scope, entry);
    return key;
  }

  private remember(client: TelegramClient, scope: string, entry: Observation) {
    const entries = this.sessions.get(client) ?? new Map<string, Observation>();
    this.sessions.set(client, entries);
    entries.delete(scope);
    entries.set(scope, entry);
    if (entries.size > 512) entries.delete(entries.keys().next().value!);
  }

  async read(client: TelegramClient, chatId: string, key: string) {
    const entry = this.sessions.get(client)?.get(chatId + '/' + key.split('/')[0]);
    if (!entry || !('location' in entry) || entry.key !== key || entry.retryAt > Date.now()) return '';
    entry.data ??= this.download(client, entry);
    const data = await entry.data;
    if (!data) {
      entry.retryAt = Date.now() + 60000;
      delete entry.data;
    }
    return data;
  }

  private async download(client: TelegramClient, entry: Entry) {
    try {
      const bytes = await client.downloadFile(entry.location, { dcId: entry.dcId });
      if (Buffer.isBuffer(bytes) && bytes.length <= 131072) return bytes.toString('base64');
    } catch {
      // A removed or inaccessible profile photo must not interrupt reading the conversation.
    }
    return '';
  }
}
