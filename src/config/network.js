import { transportLimits } from '../contracts/transport.js';
export { networkDefaults } from '../contracts/transport.js';

export const grpcLimits = Object.freeze({
  maxRequestBytes: transportLimits.maxRequestBytes,
  maxFeedPageBytes: transportLimits.maxFeedPageBytes,
  streamWriteTimeoutMs: 15_000,
  shutdownGraceMs: 2_000,
});

/** @param {NodeJS.ProcessEnv} env @param {string} name @param {number} fallback */
export function readPort(env, name, fallback) {
  const port = Number(env[name] || fallback);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${name} должен быть целым числом от 1 до 65535`);
  }
  return port;
}
