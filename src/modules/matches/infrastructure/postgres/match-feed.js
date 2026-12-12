// @ts-check
/** @import { Pool, PoolClient } from 'pg' */
/** @import { StoredItem, StoredPage, Labels } from './feed-rows.ts' */
/** @import { MatchFeedPage } from '../../../../../.cache/grpc/spektr/v1/MatchFeedPage.js' */
/** @import { MatchFeedRequest } from '../../../../../.cache/grpc/spektr/v1/MatchFeedRequest.js' */
/** @import { MatchReason } from '../../../../../.cache/grpc/spektr/v1/MatchReason.js' */
import { createHash } from 'node:crypto';
import { declareReasons, pageQuery } from './match-query.js';
import { transaction } from '../../../../db/pool.js';
import { matchFeedConfig } from '../../../../config/database.js';
import { grpcLimits } from '../../../../config/network.js';
import { matchKinds, telegramPages } from '../../../../config/telegram.js';
import { failure } from '../../../../errors.js';
import { discussionLinks, telegramPost } from '../../domain/telegram-links.ts';
import { parseMatchPage } from '../../../../contracts/matches.js';

// The SQL revision can change on every capture. Only a change to the sorted
// visible names should invalidate clients. PostgreSQL text cannot contain NUL.
/** @param {readonly string[]} labels */
function labelsVersion(labels) {
  const hash = createHash('sha256');
  for (const name of labels) hash.update(name).update('\0');
  return hash.digest('base64url');
}

/** @param {MatchFeedRequest} request */
function parameters(request) {
  const { value } = parseMatchPage(request);
  if (!value) throw failure('INVALID_ARGUMENT', 'Invalid match feed request');
  const { search, kind, collection, minPriority, beforeId, limit } = value;
  return { search: search.trim(), kind, collection, minPriority, beforeId, size: (limit || telegramPages.defaultSize) + 1 };
}

/** @param {StoredItem} row */
function feedItem({ chatId, messageId, chatKind, sourceUsername, sourceKind, discussion, sentAt, viewed, ...item }) {
  let postUrl = '';
  let commentUrl = '';
  if (item.kind === matchKinds.comment) {
    ({ postUrl, commentUrl } = discussionLinks(discussion, chatId, messageId, sourceUsername));
  } else if (['channel', 'supergroup', 'channel_or_supergroup'].includes(chatKind ?? '') || sourceKind === 'channel' || sourceUsername) {
    postUrl = telegramPost(chatId, messageId, sourceUsername);
  }
  return { ...item, ...(viewed != null && { viewed }), sentAt: new Date(sentAt).toISOString(), postUrl, commentUrl };
}

class MatchFeed {
  #pool;
  /** @type {Labels | undefined} */
  #labels;

  /** @param {Pool} pool */
  constructor(pool) {
    this.#pool = pool;
  }

  /** @param {Pool | PoolClient} db @param {MatchFeedRequest} request @param {string | undefined} viewer @param {boolean} headerOnly */
  async #read(db, request, viewer, headerOnly) {
    const { search, kind, collection, minPriority, beforeId, size } = parameters(request);
    const previous = this.#labels;
    const pattern = search ? '%' + search.replace(/[\\%_]/g, '\\$&') + '%' : '';
    const params = [pattern, kind, collection, minPriority || null, beforeId || null, size, viewer ?? null, previous?.version];
    if (!headerOnly) params.push(grpcLimits.maxFeedPageBytes);
    const query = pageQuery(search, previous?.indexed, headerOnly);
    /** @type {{rows: StoredPage[]}} */
    const { rows: [page] } = await db.query(query, params);
    if (!page) throw failure('INTERNAL');
    // A concurrent request can replace the cache during the read.
    const labels = page.collections ?? previous?.collections;
    if (!labels) throw failure('INTERNAL');
    const version = page.collections || !previous ? labelsVersion(labels) : previous.labelsVersion;
    this.#labels = { version: page.version, collections: labels, indexed: page.indexed, labelsVersion: version };
    if (page.has_more && !page.items.length) throw failure('OUT_OF_RANGE');
    const items = page.items.map(feedItem);
    const collections = request.knownCollectionsVersion === version ? [] : labels;
    return { items, nextBeforeId: page.has_more ? items.at(-1)?.id ?? '' : '', collections,
      ...(request.knownCollectionsVersion !== undefined && { collectionsVersion: version }) };
  }

  /** @param {MatchFeedRequest} [request] @param {string} [viewer] */
  list(request = {}, viewer) {
    return this.#read(this.#pool, request, viewer, false);
  }

  /** @param {MatchFeedRequest} request @param {string} viewer @param {(page: MatchFeedPage) => Promise<void>} send */
  stream(request, viewer, send) {
    return transaction(this.#pool, async db => {
      // The header, all reasons and the cursor must refer to one snapshot.
      await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
      const { collections, collectionsVersion, items, nextBeforeId } =
        await this.#read(db, { ...request, limit: 1 }, viewer, true);
      if (collections.length || collectionsVersion) await send({ collections, ...(collectionsVersion && { collectionsVersion }) });
      const [item] = items;
      if (!item) return nextBeforeId;
      await db.query(declareReasons, [item.id]);
      const size = matchFeedConfig.streamReasonBatchSize;
      // A non-holdable cursor closes automatically on commit or rollback.
      for (;;) {
        /** @type {{rows: MatchReason[]}} */
        const { rows } = await db.query(`FETCH FORWARD ${size} FROM feed_reasons`);
        if (rows.length) await send({ items: [{ ...item, reasons: rows }] });
        if (rows.length < size) return nextBeforeId;
      }
    });
  }
}

/** @param {Pool} pool */
export function createMatchFeed(pool) {
  return new MatchFeed(pool);
}
