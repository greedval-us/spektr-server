export const networkDefaults = Object.freeze({
  host: '127.0.0.1',
  httpPort: 3000,
  grpcPort: 50051,
});

export const grpcLimits = Object.freeze({
  maxRequestBytes: 8 * 1024,
  maxFeedPageBytes: 4 * 1024 * 1024,
  shutdownGraceMs: 2_000,
});

export function readPort(env, name, fallback) {
  const port = Number(env[name] || fallback);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${name} должен быть целым числом от 1 до 65535`);
  }
  return port;
}
