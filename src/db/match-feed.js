import { channelPeer, declareReasons, pageQuery } from './match-query.js';
import { transaction } from './pool.js';
import { matchFeedConfig } from '../config/database.js';
import { grpcLimits } from '../config/network.js';
import { matchKinds, telegramPages } from '../config/telegram.js';
import { failure } from '../errors.js';
import { isPublicUsername } from '../contracts/telegram.js';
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
  const path = isPublicUsername(username) ? username : 'c/' + peerId.slice('-100'.length);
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

class MatchFeed {
  #pool;
  #labels;

  constructor(pool) {
    this.#pool = pool;
  }

  async #read(db, request, viewer, headerOnly) {
    const params = parameters(request);
    const previous = this.#labels;
    const search = params[0];
    if (search) params[0] = '%' + search.replace(/[\\%_]/g, '\\$&') + '%';
    params.push(viewer ?? null, previous?.version);
    if (!headerOnly) params.push(grpcLimits.maxFeedPageBytes);
    const query = pageQuery(search, previous?.indexed, headerOnly);
    const { rows: [page] } = await db.query(query, params);
    // A concurrent request can replace the cache during the read.
    const collections = page.collections ?? previous.collections;
    this.#labels = { version: page.version, collections, indexed: page.indexed };
    if (page.has_more && !page.items.length) throw failure('OUT_OF_RANGE');
    const items = page.items.map(feedItem);
    return { items, nextBeforeId: page.has_more ? items.at(-1).id : '', collections };
  }

  list(request = {}, viewer) {
    return this.#read(this.#pool, request, viewer, false);
  }

  stream(request, viewer, send) {
    return transaction(this.#pool, async db => {
      // The header, all reasons and the cursor must refer to one snapshot.
      await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
      const { collections, items, nextBeforeId } = await this.#read(db, { ...request, limit: 1 }, viewer, true);
      if (collections.length) await send({ collections });
      if (!items.length) return nextBeforeId;
      const [item] = items;
      await db.query(declareReasons, [item.id]);
      const size = matchFeedConfig.streamReasonBatchSize;
      // A non-holdable cursor closes automatically on commit or rollback.
      for (;;) {
        const { rows } = await db.query(`FETCH FORWARD ${size} FROM feed_reasons`);
        if (rows.length) await send({ items: [{ ...item, reasons: rows }] });
        if (rows.length < size) return nextBeforeId;
      }
    });
  }
}

export function createMatchFeed(pool) {
  return new MatchFeed(pool);
}
