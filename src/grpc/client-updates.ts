import { writeFrame } from './stream.js';
import type { ClientUpdatesHandlers } from '../../.cache/grpc/spektr/v1/ClientUpdates.js';
import type { ClientReleases } from '../modules/updates/releases.ts';
import { errorCode } from '../errors.js';
import { type Authorize, rpcError, unary } from './rpc.ts';

export function updateHandlers(releases: ClientReleases, authorize: Authorize): ClientUpdatesHandlers {
  return {
    Latest: unary(async call => {
      await authorize(call);
      return releases.latest(call.request.variant);
    }),
    async Download(call) {
      try {
        await authorize(call);
        if (call.cancelled) return;
        const file = releases.open(call.request.variant, call.request.version);
        for await (const data of file) {
          if (!Buffer.isBuffer(data)) throw new TypeError();
          await writeFrame(call, { data });
        }
        call.end();
      } catch (error) {
        if (!call.cancelled) call.emit('error', rpcError(errorCode(error)));
      }
    },
  };
}
