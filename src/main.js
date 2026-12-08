import { once } from 'node:events';
import { loadConfig } from './config/index.js';
import { createPool, migrate, saveMatches } from './db/index.js';
import { grpcConfig } from './grpc/config.js';
import { startGrpcServer } from './grpc/server.js';
import { createHealthServer } from './http/health.js';
import { createSessionService } from './sessions/service.js';
import { authorizeTelegram } from './telegram/authorize.js';
import { createTelegramMonitor } from './telegram/client.js';

async function restoreAccounts(accounts, sessions, signal) {
  const remaining = accounts.values();
  async function worker() {
    for (const accountName of remaining) {
      if (signal.aborted) return;
      try {
        await sessions.connect({ accountName });
      } catch (error) {
        if (!signal.aborted) console.warn(`Не удалось подключить ${accountName} (${error.code ?? 'UNAVAILABLE'})`);
      }
    }
  }
  // Bound simultaneous MTProto handshakes while the API already accepts requests.
  await Promise.all(Array.from({ length: Math.min(8, accounts.length) }, worker));
}

async function main() {
  const { accounts, apiId, apiHash, directory, matchRules, port } = await loadConfig(process.env);
  const rpcConfig = await grpcConfig(process.env, directory);
  const pool = createPool(process.env.DATABASE_URL || undefined);
  const server = createHealthServer(pool);
  const monitor = createTelegramMonitor({
    apiId, apiHash,
    async onMessage(message) {
      const matches = matchRules(message);
      if (matches.length) await saveMatches(pool, message, matches);
    },
  });
  const handlers = createSessionService({ directory, apiId, apiHash, authorize: authorizeTelegram, connect: monitor.connect });
  const shutdown = new AbortController();
  const stopped = once(shutdown.signal, 'abort');
  const stop = () => shutdown.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  let rpc;
  let restoring;
  let stage = 'миграции PostgreSQL';
  try {
    await migrate(pool);
    stage = 'запуск gRPC';
    rpc = await startGrpcServer({ ...rpcConfig, handlers });
    stage = 'запуск HTTP';
    server.listen(port, process.env.HOST || '127.0.0.1');
    await once(server, 'listening');
    console.info(`Spektr запущен. HTTP ${port}, gRPC ${rpc.port}. Сохранено сессий: ${accounts.length}.`);
    restoring = restoreAccounts(accounts, handlers, shutdown.signal);
    await stopped;
  } catch (error) {
    // External clients can embed connection details in error messages.
    const code = /^[A-Z0-9_]{1,40}$/.test(error.code) ? ` (${error.code})` : '';
    throw new Error(`Ошибка на этапе «${stage}»${code}`);
  } finally {
    stop();
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    await rpc?.stop();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    try {
      await monitor.stop();
      await restoring;
    } finally {
      await pool.end();
    }
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
