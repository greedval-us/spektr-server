import { channelPeer, pageQuery } from './match-query.js';
import { matchKinds, telegramPages } from '../config/telegram.js';
import { failure } from '../errors.js';
import { isPositiveId, isRulePriority } from '../validation.js';

function invalidArgument() {
  throw failure('INVALID_ARGUMENT', 'Invalid match feed request');
}

function text(value) {
  if (typeof value !== 'string' || value.includes('\0') || !value.isWellFormed()) invalidArgument();
  return value;
}

function parameters({ search = '', kind = '', collection = '', minPriority = '', beforeId = '', limit = 0 }) {
  if (kind !== '' && !Object.values(matchKinds).includes(kind)) invalidArgument();
  if (!Number.isInteger(limit) || limit < 0 || limit > telegramPages.maxSize) invalidArgument();
  if (beforeId !== '' && !isPositiveId(beforeId)) invalidArgument();
  if (minPriority !== '' && (typeof minPriority !== 'string' || !/^(0|[1-9]\d{0,9})$/.test(minPriority) ||
      !isRulePriority(Number(minPriority)))) invalidArgument();
  return [text(search).trim(), kind, text(collection), minPriority || null, beforeId || null, (limit || telegramPages.defaultSize) + 1];
}

function telegramPost(peerId, messageId, username) {
  if (typeof peerId !== 'string' || !channelPeer.test(peerId) ||
      typeof messageId !== 'string' || !/^[1-9]\d{0,9}$/.test(messageId) || Number(messageId) > 2147483647) return '';
  const path = typeof username === 'string' && /^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(username)
    ? username : 'c/' + peerId.slice('-100'.length);
  return `https://t.me/${path}/${messageId}`;
}

function feedItem({ chatId, messageId, chatKind, sourceUsername, sourceKind, discussion, sentAt, viewed, ...item }) {
  let postUrl = '';
  let commentUrl = '';
  if (item.kind === matchKinds.comment) {
    if (discussion.discussionChatId === chatId) {
      postUrl = telegramPost(discussion.channelId, discussion.postId, sourceUsername);
      if (postUrl && telegramPost(chatId, messageId)) commentUrl = `${postUrl}?comment=${messageId}`;
    }
  } else if (['channel', 'supergroup', 'channel_or_supergroup'].includes(chatKind) || sourceKind === 'channel' || sourceUsername) {
    postUrl = telegramPost(chatId, messageId, sourceUsername);
  }
  if (viewed != null) item.viewed = viewed;
  return { ...item, sentAt: new Date(sentAt).toISOString(), postUrl, commentUrl };
}

export function createMatchFeed(pool) {
  let labels;
  return {
    async list(request = {}, viewer) {
      const params = parameters(request);
      const previous = labels;
      const search = params[0];
      if (search) params[0] = '%' + search.replace(/[\\%_]/g, '\\$&') + '%';
      const query = pageQuery(search, previous?.indexed);
      const { rows: [page] } = await pool.query(query, [...params, viewer ?? null, previous?.version]);
      // Read the cache key and the page under the same snapshot. A concurrent read
      // can replace the shared cache, so reuse only this request's original labels.
      const collections = page.collections ?? previous.collections;
      labels = { version: page.version, collections, indexed: page.indexed };
      const items = page.items.map(feedItem);
      return { items, nextBeforeId: page.has_more ? items.at(-1).id : '', collections };
    },
  };
}
