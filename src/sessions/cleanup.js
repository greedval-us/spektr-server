import { randomUUID } from 'node:crypto';
import { validateAccountName } from '../config/index.js';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
function failure(code) { return Object.assign(new Error(code), { code }); }

export function createCleanupService({ monitor, store, refreshMemberships, now = Date.now }) {
  const previews = new Map();
  const reading = new Map();
  const jobs = new Map();
  let stopping = false;

  function validate(name) {
    try { validateAccountName(name); } catch { throw failure('INVALID_ARGUMENT'); }
  }

  async function status({ accountName, jobId = '' }) {
    validate(accountName);
    if (jobId && !uuid.test(jobId)) throw failure('INVALID_ARGUMENT');
    const result = await store.status(accountName, jobId);
    if (result.status === 'running' && !jobs.has(accountName)) {
      await store.recover(accountName);
      return store.status(accountName, jobId);
    }
    return result;
  }

  async function preview({ accountName }) {
    validate(accountName);
    if (stopping || jobs.has(accountName)) throw failure('FAILED_PRECONDITION');
    if (reading.has(accountName)) return reading.get(accountName);
    const account = monitor.targetAccount(accountName);
    const work = (async () => {
      const previous = await status({ accountName });
      if (previous.status === 'running') throw failure('ALREADY_EXISTS');
      if (previous.retryAfterSeconds > 0) throw failure('RESOURCE_EXHAUSTED');
      const dialogs = await account.cleanup.list();
      if (stopping || jobs.has(accountName) || monitor.targetAccount(accountName).userId !== account.userId) throw failure('ABORTED');
      const previewId = randomUUID();
      for (const [name, plan] of previews) if (plan.expires <= now()) previews.delete(name);
      previews.set(accountName, { previewId, userId: account.userId, dialogs, expires: now() + 10 * 60_000 });
      const privateChats = dialogs.filter(d => d.kind === 'private').length;
      const channels = dialogs.filter(d => d.kind === 'channel').length;
      return { accountName, previewId, total: dialogs.length, privateChats, channels,
        groups: dialogs.length - channels - privateChats, owned: dialogs.filter(d => d.owned).length };
    })();
    reading.set(accountName, work);
    try { return await work; } finally { reading.delete(accountName); }
  }

  async function execute(accountName, plan, account, lease) {
    let live = null;
    let reason = '';
    let retryAfterSeconds = 0;
    let incomplete = false;
    function check() {
      lease.check();
      if (stopping || monitor.targetAccount(accountName).userId !== plan.userId) throw failure('ABORTED');
    }
    try {
      check();
      // A join or a change of ownership may have completed between preview and confirmation.
      const current = new Map((await account.cleanup.list(check)).map(d => [d.peerId, d]));
      for (const original of plan.dialogs) {
        check();
        const dialog = current.get(original.peerId);
        let result;
        let code;
        try {
          if (original.owned || original.unsupported || (dialog && dialog.kind !== original.kind)) result = 'blocked';
          else if (!dialog) result = original.kind === 'private' ? 'removed' : 'left';
          else result = await account.cleanup.remove(dialog, original.topId, check);
        } catch (error) {
          if (['UNAVAILABLE', 'ABORTED', 'RESOURCE_EXHAUSTED', 'DEADLINE_EXCEEDED'].includes(error.code)) throw error;
          result = 'failed';
          code = error.code || 'FAILED_PRECONDITION';
        }
        if (result === 'failed' || result === 'blocked') incomplete = true;
        await lease.record(original.peerId, result, code);
      }
      check();
      live = await account.cleanup.list(check);
      if (incomplete || live.length) reason = 'Часть диалогов осталась в аккаунте. Проверьте список.';
      if (!await refreshMemberships(accountName, plan.userId)) {
        incomplete = true;
        reason = 'Не удалось обновить список групп и каналов.';
      }
    } catch (error) {
      incomplete = true;
      if (error.code === 'RESOURCE_EXHAUSTED') {
        retryAfterSeconds = error.retryAfterSeconds || 60;
        reason = 'Telegram ограничил частоту запросов. Повторите очистку позже.';
      } else {
        reason = 'Очистка прервана. Проверьте диалоги перед повторной очисткой.';
      }
    }
    try { await lease.finish({ live, reason, retryAfterSeconds, incomplete }); }
    finally { await lease.release(); }
  }

  async function start({ accountName, previewId }) {
    validate(accountName);
    if (!uuid.test(previewId)) throw failure('INVALID_ARGUMENT');
    const prior = await store.status(accountName, previewId);
    if (prior.status !== 'idle') return prior;
    const existing = jobs.get(accountName);
    if (existing) {
      if (existing.previewId !== previewId) throw failure('ALREADY_EXISTS');
      await existing.started;
      return store.status(accountName, previewId);
    }
    const plan = previews.get(accountName);
    if (!plan || plan.previewId !== previewId || now() >= plan.expires || stopping) throw failure('FAILED_PRECONDITION');
    // Long operations hold one pooled PostgreSQL connection for the shared join lock.
    if (jobs.size >= 2) throw failure('RESOURCE_EXHAUSTED');
    const account = monitor.targetAccount(accountName);
    if (account.userId !== plan.userId) throw failure('FAILED_PRECONDITION');
    const started = store.begin(accountName, plan.userId, previewId, plan.dialogs);
    const work = started.then(lease => {
      previews.delete(accountName);
      return execute(accountName, plan, account, lease);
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

  async function forget(accountName) {
    if (jobs.has(accountName)) throw failure('FAILED_PRECONDITION');
    await reading.get(accountName)?.catch(() => {});
    previews.delete(accountName);
  }

  return { preview, start, status, forget, stop };
}
