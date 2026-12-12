import { transportLimits } from '../contracts/transport.js';
export { networkDefaults } from '../contracts/transport.js';

export const grpcLimits = Object.freeze({
  maxRequestBytes: transportLimits.maxRequestBytes,
  maxFeedPageBytes: transportLimits.maxFeedPageBytes,
  shutdownGraceMs: 2_000,
});

export function readPort(env, name, fallback) {
  const port = Number(env[name] || fallback);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${name} должен быть целым числом от 1 до 65535`);
  }
  return port;
}
