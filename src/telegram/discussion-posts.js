import { Api, utils } from 'teleproto';
import { discussionSchedule } from '../config/telegram.js';

// A channel subscriber can sometimes open individual comment threads while the
// linked group's timeline is private. Telegram verifies each thread through the post.
export async function scanDiscussionPosts({ channel, groupId, client, invoke, request, isActive,
  processMessage, store, userId, getHintedPosts, monitoringStartedAt }) {
  const key = { channelId: utils.getPeerId(channel), userId, groupId };
  const state = await store.open(key, monitoringStartedAt);
  const offsetId = await store.rotation(key);
  const peer = utils.getInputPeer(channel);
  const limit = discussionSchedule.postsPerPage;
  const recent = await request(() => client.getMessages(peer, { limit }));
  const older = offsetId ? await request(() => client.getMessages(peer, { offsetId, limit })) : recent;
  const posts = new Map();
  for (const post of [...(getHintedPosts?.(channel) ?? []), ...recent, ...older]) {
    if (post instanceof Api.Message && post.post && post.replies?.comments && post.replies.channelId != null && post.replies.replies > 0 &&
        post.peerId && utils.getPeerId(post.peerId) === key.channelId &&
        groupId === utils.getPeerId(new Api.PeerChannel({ channelId: post.replies.channelId }))) posts.set(post.id, post);
  }
  const since = Math.max(state.startedAt, channel.date ?? 0);
  let more = false;
  for (const post of posts.values()) {
    if (!isActive()) return false;
    const thread = { ...key, postId: post.id };
    const previous = await store.threadCursor(thread);
    let cursor = Math.max(previous, state.cursor);
    if (post.replies.maxId && post.replies.maxId <= cursor) continue;
    try {
      const discussion = await invoke(new Api.messages.GetDiscussionMessage({ peer, msgId: post.id }));
      const root = discussion.messages.at(-1);
      if (!(root instanceof Api.Message) || utils.getPeerId(root.peerId) !== groupId) continue;
      const origin = { channelId: key.channelId, postId: String(post.id), discussionChatId: groupId, rootId: String(root.id) };
      if (cursor === 0 && post.date < since) {
        const [prior] = await request(() => client.getMessages(peer, { replyTo: post.id, offsetDate: since, limit: 1 }));
        if (prior?.date < since && prior.peerId && utils.getPeerId(prior.peerId) === groupId) cursor = prior.id;
      }
      const page = await request(() => client.getMessages(peer, { replyTo: post.id, reverse: true,
        minId: cursor, limit: discussionSchedule.commentsPerPage }));
      let readMaxId;
      for (const message of page) {
        if (!isActive()) return false;
        if (message.id <= cursor || !message.peerId || utils.getPeerId(message.peerId) !== groupId) continue;
        if (message instanceof Api.Message && message.id !== root.id && message.date >= since) {
          await processMessage(message, origin);
          readMaxId = message.id;
        }
        cursor = message.id;
      }
      if (!isActive()) return false;
      const group = discussion.chats?.find(chat => chat instanceof Api.Channel && utils.getPeerId(chat) === groupId);
      if (readMaxId && group && !group.min && group.accessHash != null) {
        try {
          const read = await invoke(new Api.messages.ReadDiscussion({ peer: utils.getInputPeer(group),
            msgId: root.id, readMaxId }));
          if (read === false) throw new Error('Telegram did not acknowledge the comment thread.');
        } catch (error) {
          if (!['CHANNEL_PRIVATE', 'USER_NOT_PARTICIPANT', 'CHAT_FORBIDDEN'].includes(error?.errorMessage)) throw error;
        }
      }
      if (cursor > previous) await store.advanceThread({ ...thread, cursor });
      if (page.length === discussionSchedule.commentsPerPage && cursor > previous) more = true;
    } catch (error) {
      // A post can be deleted or its comment section closed while the sweep is running.
      if (!['MSG_ID_INVALID', 'TOPIC_ID_INVALID', 'CHANNEL_PRIVATE'].includes(error?.errorMessage)) throw error;
    }
  }
  if (isActive() && !more) {
    const next = older.length === limit ? older.at(-1).id : 0;
    if (next !== offsetId) await store.setRotation({ ...key, offsetId: next });
  }
  return more;
}
