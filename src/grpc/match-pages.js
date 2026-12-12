import { writeFrame } from './stream.js';
import { grpcLimits } from '../config/network.js';
import { failure } from '../errors.js';
import { rpcError } from './rpc.js';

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
  let bytes = serialize({ collections, collectionsVersion }).length;
  if (bytes > budget) throw failure('OUT_OF_RANGE');
  for (const [index, item] of items.entries()) {
    bytes += serialize({ items: [item] }).length;
    const nextBeforeId = index + 1 === items.length ? page.nextBeforeId : item.id;
    if (bytes + serialize({ nextBeforeId }).length > budget) {
      if (!index) throw failure('OUT_OF_RANGE');
      return { ...page, items: items.slice(0, index), nextBeforeId: items[index - 1].id };
    }
  }
  return page;
}

// Measure each repeated value once. Counting a whole envelope per reason
// also covers growth of the enclosing observation's length prefix.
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

function* frames({ items, collections }, serialize) {
  if (collections?.length) yield* split(collections, labels => ({ collections: labels }),
    label => serialize({ collections: [label] }).length, serialize);
  const item = items?.[0];
  if (item) yield* split(item.reasons ?? [], reasons => ({ items: [{ ...item, reasons }] }),
    reason => serialize({ items: [{ reasons: [reason] }] }).length, serialize);
}

export function streamMatch(authorize, feed, serialize) {
  return async call => {
    try {
      const viewer = await authorize(call);
      if (call.cancelled) return;
      let collectionsVersion;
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
      await writeFrame(call, { nextBeforeId, collectionsVersion });
      call.end();
    } catch (error) {
      if (!call.cancelled) call.emit('error', rpcError(error?.code));
    }
  };
}
