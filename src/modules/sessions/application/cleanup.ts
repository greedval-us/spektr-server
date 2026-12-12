import type { CleanupDialog, CleanupLease, CleanupServicePorts } from '../ports/cleanup.ts';
import { randomUUID } from 'node:crypto';
import { cleanupStatuses, isCleanupActive } from '../../../contracts/transport.js';
import { sessionCleanup } from '../../../config/telegram.js';
import { executeCleanup } from './cleanup-execution.ts';
import { failure } from '../../../errors.js';
import { positiveId, requireAccountName } from '../../../request-validation.js';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

type Preview = {
  accountName: string; userId: string; previewId: string; total: number; privateChats: number; channels: number; groups: number; owned: number;
};
type RunningJob = { started: Promise<CleanupLease>; work: Promise<void>; previewId: string };
type Plan<D> = { previewId: string; userId: string; dialogs: D[]; expires: number };

export function createCleanupService<D extends CleanupDialog, P extends { status?: string; retryAfterSeconds?: number }>({
  monitor, store, refreshMemberships, now = Date.now,
}: CleanupServicePorts<D, P>) {
  const previews = new Map<string, Plan<D>>();
  const reading = new Map<string, Promise<Preview>>();
  const jobs = new Map<string, RunningJob>();
  let stopping = false;

  async function status({ accountName, jobId = '', expectedUserId }: {
    accountName: string; jobId?: string; expectedUserId?: string;
  }) {
    requireAccountName(accountName);
    if (jobId && !uuid.test(jobId)) throw failure('INVALID_ARGUMENT');
    const checkAccount = () => {
      if (expectedUserId !== undefined && monitor.targetAccount(accountName).userId !== expectedUserId) throw failure('ABORTED');
    };
    if (expectedUserId !== undefined) positiveId(expectedUserId);
    checkAccount();
    let result = await store.status(accountName, jobId);
    checkAccount();
    if (isCleanupActive(result.status) && !jobs.has(accountName)) {
      await store.recover(accountName);
      result = await store.status(accountName, jobId);
      checkAccount();
    }
    return result;
  }

  async function preview({ accountName, expectedUserId }: { accountName: string; expectedUserId: string }) {
    requireAccountName(accountName);
    positiveId(expectedUserId);
    if (stopping || jobs.has(accountName)) throw failure('FAILED_PRECONDITION');
    const account = monitor.targetAccount(accountName);
    if (account.userId !== expectedUserId) throw failure('ABORTED');
    const pending = reading.get(accountName);
    if (pending) {
      const plan = await pending;
      if (plan.userId !== expectedUserId) throw failure('ABORTED');
      return plan;
    }
    const work = (async () => {
      const previous = await status({ accountName, expectedUserId });
      if (isCleanupActive(previous.status)) throw failure('ALREADY_EXISTS');
      if ((previous.retryAfterSeconds ?? 0) > 0) throw failure('RESOURCE_EXHAUSTED');
      const dialogs = await account.cleanup.list();
      if (stopping || jobs.has(accountName) || monitor.targetAccount(accountName).userId !== expectedUserId) throw failure('ABORTED');
      const previewId = randomUUID();
      for (const [name, plan] of previews) if (plan.expires <= now()) previews.delete(name);
      previews.set(accountName, { previewId, userId: expectedUserId, dialogs, expires: now() + sessionCleanup.previewTtlMs });
      const privateChats = dialogs.filter(d => d.kind === 'private').length;
      const channels = dialogs.filter(d => d.kind === 'channel').length;
      return { accountName, userId: expectedUserId, previewId, total: dialogs.length, privateChats, channels,
        groups: dialogs.length - channels - privateChats, owned: dialogs.filter(d => d.owned).length };
    })();
    reading.set(accountName, work);
    try { return await work; } finally { reading.delete(accountName); }
  }

  async function start({ accountName, previewId }: { accountName: string; previewId: string }) {
    requireAccountName(accountName);
    if (!uuid.test(previewId)) throw failure('INVALID_ARGUMENT');
    const prior = await store.status(accountName, previewId);
    if (prior.status !== cleanupStatuses.idle) return prior;
    const existing = jobs.get(accountName);
    if (existing) {
      if (existing.previewId !== previewId) throw failure('ALREADY_EXISTS');
      await existing.started;
      return store.status(accountName, previewId);
    }
    const plan = previews.get(accountName);
    if (!plan || plan.previewId !== previewId || now() >= plan.expires || stopping) throw failure('FAILED_PRECONDITION');
    if (jobs.size >= sessionCleanup.maxConcurrentJobs) throw failure('RESOURCE_EXHAUSTED');
    const account = monitor.targetAccount(accountName);
    if (account.userId !== plan.userId) throw failure('FAILED_PRECONDITION');
    const started = store.begin(accountName, plan.userId, previewId, plan.dialogs);
    const work = started.then(lease => {
      previews.delete(accountName);
      return executeCleanup({
        accountName, plan, cleanup: account.cleanup, lease, refreshMemberships,
        isCurrent: () => !stopping && monitor.targetAccount(accountName).userId === plan.userId,
      });
    }).catch(() => {
      // A database disconnect releases the session lock. Recovery marks the job as interrupted.
    }).finally(() => jobs.delete(accountName));
    jobs.set(accountName, { started, work, previewId });
    await started;
    return store.status(accountName, previewId);
  }

  async function stop() {
    stopping = true;
    previews.clear();
    await Promise.allSettled([...reading.values(), ...Array.from(jobs.values(), job => job.work)]);
  }

  async function forget(accountName: string) {
    if (jobs.has(accountName)) throw failure('FAILED_PRECONDITION');
    await reading.get(accountName)?.catch(() => {});
    previews.delete(accountName);
  }

  return { preview, start, status, forget, stop };
}
