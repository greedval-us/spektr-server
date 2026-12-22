import { Api } from 'teleproto';
import { BinaryReader } from 'teleproto/extensions/BinaryReader';

export function readKey(request: Api.AnyRequest, dcId: number | undefined, timeout: number) {
  if (!(request instanceof Api.messages.GetDialogs ||
        request instanceof Api.messages.GetHistory || request instanceof Api.messages.GetReplies ||
        request instanceof Api.channels.GetMessages || request instanceof Api.messages.GetMessages ||
        request instanceof Api.messages.GetForumTopics || request instanceof Api.contacts.ResolveUsername ||
        (request instanceof Api.channels.GetChannels && request.id.length === 1) ||
        request instanceof Api.channels.GetFullChannel || request instanceof Api.messages.GetFullChat ||
        request instanceof Api.messages.GetDiscussionMessage)) return;
  return [dcId ?? 'home', timeout, request.getBytes().toString('base64')].join(':');
}

// Teleproto initializes messages and reverses history pages in place. Serialize only on contention,
// before any consumer can mutate the original. Never cache a completed page.
export function responseProvider(value: unknown, subscribers: number) {
  if (subscribers < 2 || !(value instanceof Api.messages.Dialogs || value instanceof Api.messages.DialogsSlice ||
      value instanceof Api.messages.Messages || value instanceof Api.messages.MessagesSlice ||
      value instanceof Api.messages.ChannelMessages || value instanceof Api.messages.ForumTopics)) {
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
