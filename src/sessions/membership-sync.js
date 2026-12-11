import { telegramConfig } from '../config/telegram.js';

const { membershipFreshnessMs, membershipRetryMs, membershipChangeDelayMs, membershipChangeGapMs } = telegramConfig;

// One coordinator per Telegram identity. Push notifications are hints. Only a
// complete dialog scan may publish membership or authorize a new assignment.
export function createMembershipSync({ accountName, userId, monitor, store, now, isOnline, predecessor, onSynchronized }) {
  let stopped = false;
  let work;
  let timer;
  let changed = false;
  let nextChangeAt = 0;
  let retryAt = 0;
  let completedAt = null;
  let chatIds;
  const current = () => !stopped && isOnline();

  function schedule(delay) {
    if (timer || stopped) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (current()) synchronize();
    }, delay);
    timer.unref();
  }

  function notify() {
    if (stopped) return;
    changed = true;
    if (!work && now() >= retryAt) schedule(Math.max(membershipChangeDelayMs, nextChangeAt - now()));
  }

  async function scan() {
    // Finish the previous identity's write before publishing under the same name.
    await predecessor;
    predecessor = null;
    if (!current()) return;
    const startedAt = await store.identify(accountName, userId);
    if (!current()) return;
    const account = monitor.targetAccount(accountName);
    const rows = await account.listMemberships();
    if (!current()) return;
    const published = await store.replace(accountName, userId, rows, startedAt);
    if (!current()) return;
    if (!published) {
      completedAt = null;
      schedule(membershipRetryMs);
      return;
    }
    completedAt = now();
    retryAt = 0;
    const added = chatIds && rows.some(row => !chatIds.has(row.chatId));
    chatIds = new Set(rows.map(row => row.chatId));
    if (added) account.wakeReader?.();
    return true;
  }

  function synchronize() {
    if (stopped || work || timer || now() < retryAt) return;
    if (changed) nextChangeAt = now() + membershipChangeGapMs;
    changed = false;
    work = scan().catch(error => {
      const wait = Number(error?.retryAfterSeconds);
      retryAt = now() + (Number.isFinite(wait) ? Math.max(membershipRetryMs, wait * 1000) : membershipRetryMs);
    }).then(updated => {
      work = undefined;
      if (!current()) return;
      // An update received during pagination may concern an already scanned page.
      if (changed) notify();
      if (updated) onSynchronized?.();
    });
  }

  function ensureFresh(force = false) {
    if (!force && !work && !timer && !changed && !retryAt && completedAt !== null &&
        now() - completedAt < membershipFreshnessMs) return true;
    synchronize();
    return false;
  }

  async function refreshAfterCleanup() {
    await work;
    if (!current()) return false;
    if (changed) {
      clearTimeout(timer);
      timer = undefined;
    }
    completedAt = null;
    synchronize();
    await work;
    return current() && completedAt !== null;
  }

  function stop() {
    stopped = true;
    clearTimeout(timer);
    return work ?? predecessor;
  }

  return { userId, notify, ensureFresh, refreshAfterCleanup, stop,
    get status() { return work || timer ? 'syncing' : retryAt ? 'error' : 'ready'; },
  };
}
