// @ts-check
/** @import { Pool, PoolClient } from 'pg' */
/** @import { StoredPage, Labels } from './feed-rows.ts' */
/** @import { MatchFeedPage } from '../../../../../.cache/grpc/spektr/v1/MatchFeedPage.js' */
/** @import { MatchFeedRequest } from '../../../../../.cache/grpc/spektr/v1/MatchFeedRequest.js' */
/** @import { MatchReason } from '../../../../../.cache/grpc/spektr/v1/MatchReason.js' */
import { reviewFilter } from './review-query.ts';
import { resolveLabels, feedPage } from './feed-page.js';
import { declareReasons, markFilteredQuery, pageQuery, unreadQuery } from './match-query.js';
import { transaction } from '../../../../db/pool.js';
import { matchFeedConfig } from '../../../../config/database.js';
import { grpcLimits } from '../../../../config/network.js';
import { telegramPages } from '../../../../config/telegram.js';
import { failure } from '../../../../errors.js';
import { parseMatchPage } from '../../../../contracts/matches.js';

/** @param {MatchFeedRequest} request */
function parameters(request) {
  const { value } = parseMatchPage(request);
  if (!value) throw failure('INVALID_ARGUMENT', 'Invalid match feed request');
  const { search, kind, collection, minPriority, beforeId, limit } = value;
  const collections = value.collections ?? (collection ? [collection] : []);
  return { search: search.trim(), kind, collections, minPriority, beforeId, size: (limit || telegramPages.defaultSize) + 1 };
}

/** @param {string} search */
function searchPattern(search) {
  return search ? '%' + search.replace(/[\\%_]/g, '\\$&') + '%' : '';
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
    const { search, kind, collections, minPriority, beforeId, size } = parameters(request);
    const previous = this.#labels;
    const pattern = searchPattern(search);
    const params = [pattern, kind, collections, minPriority || null, beforeId || null, size, viewer ?? null, previous?.version];
    if (!headerOnly) params.push(grpcLimits.maxFeedPageBytes);
    const review = request.review && reviewFilter(request.review);
    if (review) params.push(JSON.stringify(review));
    const query = pageQuery(search, previous?.indexed, headerOnly, !!review, review?.grouping, request.sortBy, request.ascending, request.unreadOnly);
    /** @type {{rows: StoredPage[]}} */
    const { rows: [page] } = await db.query(query, params);
    if (!page) throw failure('INTERNAL');
    this.#labels = resolveLabels(page, previous);
    return feedPage(page, this.#labels, request);
  }

  /** @param {MatchFeedRequest} request @param {string} viewer */
  #unread(request, viewer) {
    const { search, kind, collections, minPriority } = parameters(request);
    const review = reviewFilter(request.review ?? {});
    const args = /** @type {const} */ ([search, this.#labels?.indexed ?? true, review.grouping]);
    const params = [searchPattern(search), kind, collections, minPriority || null, viewer, JSON.stringify(review)];
    return { args, params };
  }

  /** @param {MatchFeedRequest} request @param {string} viewer */
  async countUnread(request, viewer) {
    const { args, params } = this.#unread(request, viewer);
    /** @type {{ rows: { count: string }[] }} */
    const { rows: [result] } = await this.#pool.query(unreadQuery(...args), params);
    if (!result) throw failure('INTERNAL');
    return result;
  }

  /** @param {MatchFeedRequest} request @param {string} viewer */
  async markFiltered(request, viewer) {
    // Refuse an absent selection rather than treating a missing payload as all messages.
    if (!request.review || !request.unreadOnly || request.beforeId || request.limit) throw failure('INVALID_ARGUMENT');
    const { args, params } = this.#unread(request, viewer);
    await this.#pool.query(markFilteredQuery(...args), params);
    return {};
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
