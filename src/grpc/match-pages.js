import { grpcLimits } from '../config/network.js';
import { failure } from '../errors.js';
import { rpcError } from './rpc.js';

// Repeated fields are encoded independently, including the length of each
// observation. Count complete entries only, reserving the exact cursor size.
export function boundedPage(page, serialize, budget = grpcLimits.maxFeedPageBytes) {
  const { items = [], collections } = page;
  let bytes = serialize({ collections }).length;
  if (bytes > budget) throw failure('OUT_OF_RANGE');
  for (const [index, item] of items.entries()) {
    bytes += serialize({ items: [item] }).length;
    const nextBeforeId = index + 1 === items.length ? page.nextBeforeId : item.id;
    if (bytes + serialize({ nextBeforeId }).length > budget) {
      if (!index) throw failure('OUT_OF_RANGE');
      return { collections, items: items.slice(0, index), nextBeforeId: items[index - 1].id };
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

// grpc-js can skip a pending write callback after cancellation. Always
// reject the producer so its cursor and PostgreSQL connection are released.
async function writeFrame(call, frame) {
  if (call.cancelled) throw failure('CANCELLED');
  const write = Promise.withResolvers();
  const cancel = () => write.reject(failure('CANCELLED'));
  call.once('cancelled', cancel);
  try {
    call.write(frame, error => error ? write.reject(error) : write.resolve());
    await write.promise;
  } finally {
    call.off('cancelled', cancel);
  }
}

export function streamMatch(authorize, feed, serialize) {
  return async call => {
    try {
      const viewer = await authorize(call);
      if (call.cancelled) return;
      async function send(batch) {
        for (const frame of frames(batch, serialize)) await writeFrame(call, frame);
      }
      let nextBeforeId;
      if (feed.stream) nextBeforeId = await feed.stream(call.request, viewer, send);
      else {
        const page = await feed.list({ ...call.request, limit: 1 }, viewer);
        await send(page);
        nextBeforeId = page.nextBeforeId;
      }
      await writeFrame(call, { nextBeforeId });
      call.end();
    } catch (error) {
      if (!call.cancelled) call.emit('error', rpcError(error?.code));
    }
  };
}
