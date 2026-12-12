import { grpcLimits } from '../config/network.js';
import { failure } from '../errors.js';
import { rpcError } from './rpc.js';
import { writeFrame } from './stream.js';

// Each value is a top-level repeated message. Its wire size is independent
// of the other values, including protobuf's tag and length prefix.
export function* catalogFrames(page, serialize, budget = grpcLimits.maxFeedPageBytes) {
  const fields = Object.keys(page).filter(key => Array.isArray(page[key]));
  let frame = Object.fromEntries(Object.entries(page).filter(([key]) => !fields.includes(key)));
  let size = serialize(frame).length;
  if (size > budget) throw failure('OUT_OF_RANGE');
  for (const field of fields) {
    for (const value of page[field]) {
      const bytes = serialize({ [field]: [value] }).length;
      if (bytes > budget) throw failure('OUT_OF_RANGE');
      if (size + bytes > budget) {
        yield frame;
        frame = {};
        size = 0;
      }
      (frame[field] ??= []).push(value);
      size += bytes;
    }
  }
  yield frame;
}

export function catalogEndpoint(authorize, read, serialize, streamSnapshot) {
  return {
    async list(request) {
      const page = await read(request);
      if (serialize(page).length > grpcLimits.maxFeedPageBytes) throw failure('OUT_OF_RANGE');
      return page;
    },
    async stream(call) {
      try {
        await authorize(call);
        if (call.cancelled) return;
        const send = async page => {
          for (const frame of catalogFrames(page, serialize)) await writeFrame(call, frame);
        };
        if (streamSnapshot) await streamSnapshot(call.request, send);
        else await send(await read(call.request));
        call.end();
      } catch (error) {
        if (!call.cancelled) call.emit('error', rpcError(error?.code));
      }
    },
  };
}
