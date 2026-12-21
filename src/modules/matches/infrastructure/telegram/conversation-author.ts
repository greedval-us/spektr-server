import { Api, utils } from 'teleproto';

// Use only the sender attached to this message. Forward origins and signatures
// cannot identify an anonymous administrator or the person posting as a channel.
export function conversationAuthor(message: Api.Message) {
  const peer = message.fromId ?? (message.post ? message.peerId : undefined);
  const senderId = peer ? utils.getPeerId(peer) : '';
  const entity = message.sender ?? (message.post ? message.chat : undefined);
  const author = entity && utils.getPeerId(entity) === senderId ? entity : undefined;
  const account = author instanceof Api.User || author instanceof Api.Channel ? author : undefined;
  const user = account instanceof Api.User ? account : undefined;
  const username = account?.username || account?.usernames?.find(name => name.active)?.username || '';
  const sender = user?.deleted ? 'Удалённый аккаунт' : (author && utils.getDisplayName(author)) || '';
  const senderKind = peer instanceof Api.PeerUser ? (user?.bot ? 'bot' : 'user')
    : peer instanceof Api.PeerChat || (account instanceof Api.Channel && account.megagroup) ? 'group'
    : peer instanceof Api.PeerChannel ? 'channel' : '';
  return { sender, senderId, username, senderKind, verified: !!account?.verified, signature: message.postAuthor ?? '' };
}
