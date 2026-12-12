import { failure } from '../errors.js';

// grpc-js can skip a pending write callback after cancellation. Always
// reject the producer so its cursor and PostgreSQL connection are released.
export async function writeFrame(call, frame) {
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
