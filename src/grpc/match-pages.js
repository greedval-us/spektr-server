import { itemCursor } from '../modules/matches/infrastructure/postgres/feed-page.js';
import { writeFrame } from './stream.js';
import { grpcLimits } from '../config/network.js';
import { errorCode, failure } from '../errors.js';
import { rpcError } from './rpc.ts';

/** @typedef {(value: MatchFeedPage) => Buffer} Serializer */
// Repeated fields are encoded independently, including the length of each
// observation. Count complete entries only, reserving the exact cursor size.
/**
 * @import { MatchFeedPage } from '../../.cache/grpc/spektr/v1/MatchFeedPage.js'
 * @param {MatchFeedPage} page
 * @param {(value: MatchFeedPage) => Buffer} serialize
 * @returns {MatchFeedPage}
 */
export function boundedPage(page, serialize, budget = grpcLimits.maxFeedPageBytes) {
  const { items = [], collections, collectionsVersion } = page;
  let bytes = serialize({ ...(collections && { collections }), ...(collectionsVersion !== undefined && { collectionsVersion }) }).length;
  if (bytes > budget) throw failure('OUT_OF_RANGE');
  for (const [index, item] of items.entries()) {
    bytes += serialize({ items: [item] }).length;
    const nextBeforeId = index + 1 === items.length ? page.nextBeforeId : itemCursor(item);
    if (bytes + serialize(nextBeforeId === undefined ? {} : { nextBeforeId }).length > budget) {
      if (!index) throw failure('OUT_OF_RANGE');
      const cursor = itemCursor(items[index - 1]);
      if (!cursor) throw failure('OUT_OF_RANGE');
      return { ...page, items: items.slice(0, index), nextBeforeId: cursor };
    }
  }
  return page;
}

// Measure each repeated value once. Counting a whole envelope per reason
// also covers growth of the enclosing observation's length prefix.
/** @template T
 * @param {T[]} values @param {(items: T[]) => MatchFeedPage} frame
 * @param {(value: T) => number} measure @param {Serializer} serialize */
function* split(values, frame, measure, serialize) {
  const base = serialize(frame([])).length;
  if (base > grpcLimits.maxFeedPageBytes) throw failure('OUT_OF_RANGE');
  let part = [];
  let size = base;
  for (const value of values) {
    const bytes = measure(value);
    if (size + bytes > grpcLimits.maxFeedPageBytes) {
      if (part.length) yield frame(part);
      if (base + bytes > grpcLimits.maxFeedPageBytes &&
          serialize(frame([value])).length > grpcLimits.maxFeedPageBytes) throw failure('OUT_OF_RANGE');
      part = [];
      size = base;
    }
    part.push(value);
    size += bytes;
  }
  yield frame(part);
}

/** @param {MatchFeedPage} page @param {Serializer} serialize */
function* frames({ items, collections }, serialize) {
  if (collections?.length) yield* split(collections, labels => ({ collections: labels }),
    label => serialize({ collections: [label] }).length, serialize);
  const item = items?.[0];
  if (item) yield* split(item.reasons ?? [], reasons => ({ items: [{ ...item, reasons }] }),
    reason => serialize({ items: [{ reasons: [reason] }] }).length, serialize);
}

/** @param {import('./rpc.ts').Authorize} authorize
 * @param {import('./session-handlers.ts').Handlers['matchFeed']} feed @param {Serializer} serialize
 * @returns {import('./session-handlers.ts').ServiceHandlers['streamMatch']} */
export function streamMatch(authorize, feed, serialize) {
  return async call => {
    try {
      const viewer = await authorize(call);
      if (call.cancelled) return;
      /** @type {string | undefined} */
      let collectionsVersion;
      /** @param {MatchFeedPage} batch */
      async function send(batch) {
        if (batch.collectionsVersion) collectionsVersion = batch.collectionsVersion;
        for (const frame of frames(batch, serialize)) await writeFrame(call, frame);
      }
      let nextBeforeId;
      if (feed.stream) nextBeforeId = await feed.stream(call.request, viewer, send);
      else {
        const page = await feed.list({ ...call.request, limit: 1 }, viewer);
        await send(page);
        nextBeforeId = page.nextBeforeId;
      }
      // Only a complete stream may publish a new client-side label cache.
      await writeFrame(call, { nextBeforeId, ...(collectionsVersion && { collectionsVersion }) });
      call.end();
    } catch (error) {
      if (!call.cancelled) call.emit('error', rpcError(errorCode(error)));
    }
  };
}
