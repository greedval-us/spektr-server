import { WorkspaceRetention } from './modules/workspace/retention.ts';
import { dictionaries, primary, wiki } from './config/dictionary.ts';
import { LocalEditJournal } from './modules/matches/infrastructure/local/edit-journal.ts';
import { errorCode } from './errors.js';
import { once } from 'node:events';
import { listAccountNames, loadConfig } from './config/index.js';
import { createPool, migrate } from './db/index.js';
import { grpcConfig } from './grpc/config.js';
import { createClientAccess } from './grpc/client-access.js';
import { startGrpcServer } from './grpc/server.js';
import { createHealthServer } from './http/health.js';
import { createServices } from './runtime/services.js';
import { restoreAccounts } from './runtime/restore-accounts.js';

async function main() {
  const config = await loadConfig(process.env);
  const { accounts, directory, host, port } = config;
  const rpcConfig = await grpcConfig(process.env, directory);
  const pool = createPool(process.env.DATABASE_URL || undefined, config.poolSize);
  const retention = new WorkspaceRetention(pool, config.retentionDays);
  const server = createHealthServer(pool);
  const journal = new LocalEditJournal(directory);
  const { handlers, cleanupStore, sessions, worker, cleanup, monitor, memberships, refresh, supervisor } = createServices(pool, config, journal);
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
    stage = 'восстановление журнала правок Telegram';
    await journal.open();
    stage = 'восстановление очистки сессий';
    retention.start();
    await cleanupStore.recover();
    stage = 'завершение удаления сессий';
    const removals = await sessions.recoverRemovals();
    const restorableAccounts = removals ? await listAccountNames(directory) : accounts;
    stage = 'загрузка правил сбора';
    await primary.start(directory,
      async revision => {
        await dictionaries.activate();
        console.info('Загружен словарь OpenCorpora, ревизия ' + revision);
      },
      () => console.warn('Не удалось обновить OpenCorpora. Используется ревизия ' + dictionaries.versions().primaryRevision));
    await wiki.start(directory,
      async date => {
        await dictionaries.activate();
        console.info('Загружен Викисловарь от ' + date);
      },
      () => console.warn('Не удалось обновить Викисловарь. Используется версия от ' + dictionaries.versions().wikiDate));
    await dictionaries.activate();
    await refresh.start();
    stage = 'запуск gRPC';
    rpc = await startGrpcServer({ ...rpcConfig, handlers, clientAccess: createClientAccess(pool) });
    stage = 'запуск HTTP';
    server.listen(port, host);
    await once(server, 'listening');
    console.info(`Spektr запущен. HTTP ${port}, gRPC ${rpc.port}. Сохранено сессий: ${restorableAccounts.length}.`);
    supervisor.start(name => sessions.connect({ accountName: name }), monitor.probe);
    restoring = restoreAccounts(restorableAccounts, handlers, shutdown.signal, config.supervision.concurrency).then(() => {
      if (!shutdown.signal.aborted) worker.start();
    });
    await stopped;
  } catch (error) {
    // External clients can embed connection details in error messages.
    const key = errorCode(error);
    const code = key && /^[A-Z0-9_]{1,40}$/.test(key) ? ` (${key})` : '';
    throw new Error(`Ошибка на этапе «${stage}»${code}`);
  } finally {
    primary.stop();
    wiki.stop();
    stop();
    const pruned = retention.stop();
    const supervised = supervisor.stop();
    const drained = refresh.stop();
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    try {
      await rpc?.stop();
      await cleanup.stop();
      await worker.stop();
      if (server.listening) await new Promise(resolve => server.close(resolve));
      const stoppedMemberships = memberships.stop();
      try {
        await monitor.stop();
        await restoring;
        await supervised;
      } finally {
        await stoppedMemberships;
        await drained;
        await pruned;
      }
    } finally {
      try { await journal.close(); }
      finally { await pool.end(); }
    }
  }
}

main().catch(/** @param {unknown} error */ error => {
  console.error(error instanceof Error ? error.message : 'Не удалось запустить Spektr.');
  process.exitCode = 1;
});
