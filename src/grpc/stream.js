import { grpcLimits } from '../config/network.js';
import { failure } from '../errors.js';

// grpc-js can skip a pending write callback after cancellation. Always
// reject the producer so its cursor and PostgreSQL connection are released.
/**
 * @template Request, Frame
 * @param {import('@grpc/grpc-js').ServerWritableStream<Request, Frame>} call
 * @param {Frame} frame
 * @param {number} [timeoutMs]
 */
export async function writeFrame(call, frame, timeoutMs = grpcLimits.streamWriteTimeoutMs) {
  if (call.cancelled) throw failure('CANCELLED');
  /** @type {PromiseWithResolvers<void>} */
  const write = Promise.withResolvers();
  const cancel = () => write.reject(failure('CANCELLED'));
  const deadline = setTimeout(() => write.reject(failure('DEADLINE_EXCEEDED')), timeoutMs);
  call.once('cancelled', cancel);
  try {
    /** @param {Error | null} [error] */
    const complete = error => error ? write.reject(error) : write.resolve();
    call.write(frame, complete);
    await write.promise;
  } finally {
    clearTimeout(deadline);
    call.off('cancelled', cancel);
  }
}
