import { grpcLimits } from '../config/network.js';
import { errorCode, failure } from '../errors.js';
import { rpcError } from './rpc.ts';
import { writeFrame } from './stream.js';

// Each value is a top-level repeated message. Its wire size is independent
// of the other values, including protobuf's tag and length prefix.
/**
 * @template {object} Page
 * @param {Page} page @param {(page: Page) => Buffer} serialize @param {number} [budget]
 * @returns {Generator<Page>}
 */
export function* catalogFrames(page, serialize, budget = grpcLimits.maxFeedPageBytes) {
  /** @type {[string, unknown][]} */
  const entries = Object.entries(page);
  /** @type {Record<string, unknown>} */
  let frame = Object.fromEntries(entries.filter(([, value]) => !Array.isArray(value)));
  let size = serialize(/** @type {Page} */ (frame)).length;
  if (size > budget) throw failure('OUT_OF_RANGE');
  for (const [field, values] of entries) {
    if (!Array.isArray(values)) continue;
    for (const value of values) {
      const bytes = serialize(/** @type {Page} */ ({ [field]: [value] })).length;
      if (bytes > budget) throw failure('OUT_OF_RANGE');
      if (size + bytes > budget) {
        yield /** @type {Page} */ (frame);
        frame = {};
        size = 0;
      }
      const group = frame[field];
      if (Array.isArray(group)) group.push(value);
      else frame[field] = [value];
      size += bytes;
    }
  }
  yield /** @type {Page} */ (frame);
}

/**
 * @template Request
 * @template {object} Page
 * @param {import('./rpc.ts').Authorize} authorize
 * @param {(request: Request) => Promise<Page>} read
 * @param {(page: Page) => Buffer} serialize
 * @param {((request: Request, send: (page: Page) => Promise<void>) => Promise<void>) | undefined} streamSnapshot
 */
export function catalogEndpoint(authorize, read, serialize, streamSnapshot) {
  return {
    /** @param {Request} request */
    async list(request) {
      const page = await read(request);
      if (serialize(page).length > grpcLimits.maxFeedPageBytes) throw failure('OUT_OF_RANGE');
      return page;
    },
    /** @param {import('@grpc/grpc-js').ServerWritableStream<Request, Page>} call */
    async stream(call) {
      try {
        await authorize(call);
        if (call.cancelled) return;
        /** @param {Page} page */
        const send = async page => {
          for (const frame of catalogFrames(page, serialize)) await writeFrame(call, frame);
        };
        if (streamSnapshot) await streamSnapshot(call.request, send);
        else await send(await read(call.request));
        call.end();
      } catch (error) {
        if (!call.cancelled) call.emit('error', rpcError(errorCode(error)));
      }
    },
  };
}
