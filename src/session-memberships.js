import { createMembershipDetailsReader } from './sessions/membership-details.js';
import { telegramConfig } from './config/telegram.js';

const freshnessMs = telegramConfig.membershipFreshnessMs;
const retryMs = 30_000;

export function createMembershipService({ monitor, store, detailsStore, now = Date.now, onSynchronized }) {
  const sessions = new Map();
  const pending = new Set();
  const readDetails = createMembershipDetailsReader({ monitor, store: detailsStore, now });
  let stopping = false;

  function onlineUser(accountName) {
    return monitor.connectedSessions().find(session => session.accountName === accountName)?.userId;
  }

  function sessionState(accountName, userId) {
    let state = sessions.get(accountName);
    if (!state || state.userId !== userId) {
      // Finish any write for the previous identity before publishing the new one.
      state = { userId, predecessor: state?.work, completedAt: null, retryAt: 0, work: null };
      sessions.set(accountName, state);
    }
    return state;
  }

  function synchronize(accountName, state) {
    if (stopping || state.work || now() < state.retryAt) return;
    async function run() {
      await state.predecessor;
      state.predecessor = null;
      const stillCurrent = () => !stopping && sessions.get(accountName) === state && onlineUser(accountName) === state.userId;
      if (!stillCurrent()) return;
      const startedAt = await store.identify(accountName, state.userId);
      if (!stillCurrent()) return;
      const rows = await monitor.targetAccount(accountName).listMemberships();
      if (!stillCurrent()) return;
      await store.replace(accountName, state.userId, rows, startedAt);
      if (!stillCurrent()) return;
      state.completedAt = now();
      state.retryAt = 0;
      return true;
    }
    const work = run().catch(error => {
      const wait = Number(error?.retryAfterSeconds);
      state.retryAt = now() + (Number.isFinite(wait) ? Math.max(retryMs, wait * 1000) : retryMs);
    }).then(updated => {
      pending.delete(work);
      state.work = null;
      if (updated && !stopping) onSynchronized?.();
    });
    state.work = work;
    pending.add(work);
  }

  function connected({ accountName, userId }) {
    if (stopping) return;
    const state = sessionState(accountName, userId);
    if (state.completedAt === null || now() - state.completedAt >= freshnessMs) synchronize(accountName, state);
  }

  function isReadyForAssignment(online, force = false) {
    if (stopping) return false;
    const current = new Map(monitor.connectedSessions().map(s => [s.accountName, s.userId]));
    if (current.size !== online.length || online.some(s => current.get(s.accountName) !== s.userId)) return false;
    let ready = true;
    for (const { accountName, userId } of online) {
      const state = sessionState(accountName, userId);
      if (force || state.work || state.retryAt || state.completedAt === null || now() - state.completedAt >= freshnessMs) {
        synchronize(accountName, state);
        ready = false;
      }
    }
    return ready;
  }

  async function list({ accountName, beforeId, limit, refresh = false }) {
    const online = onlineUser(accountName);
    const state = online ? sessionState(accountName, online) : sessions.get(accountName);
    const page = await store.list({ accountName, userId: state?.userId, beforeId, limit });
    if (onlineUser(accountName) !== online || sessions.get(accountName) !== state) {
      throw Object.assign(new Error('Session changed while reading memberships.'), { code: 'ABORTED' });
    }
    if (!online) return { ...page, syncState: 'offline' };
    if (refresh || !page.syncedAt || now() - Date.parse(page.syncedAt) >= freshnessMs) {
      synchronize(accountName, state);
    }
    const syncState = state.work ? 'syncing' : state.retryAt ? 'error' : 'ready';
    return { ...page, syncState };
  }

  function stop() {
    stopping = true;
    return Promise.allSettled(pending);
  }

  async function forget(accountName) {
    const state = sessions.get(accountName);
    sessions.delete(accountName);
    await state?.work;
  }

  function get({ accountName, chatId }) {
    const online = onlineUser(accountName);
    const state = online ? sessionState(accountName, online) : sessions.get(accountName);
    function checkCurrent() {
      if (stopping || onlineUser(accountName) !== online || sessions.get(accountName) !== state) {
        throw Object.assign(new Error('Session changed while reading group details.'), { code: 'ABORTED' });
      }
    }
    checkCurrent();
    const work = readDetails(accountName, chatId, state?.userId, Boolean(online), checkCurrent);
    pending.add(work);
    return work.finally(() => pending.delete(work));
  }

  async function refreshAfterCleanup(accountName, userId) {
    const state = sessionState(accountName, userId);
    await state.work;
    if (stopping || onlineUser(accountName) !== userId || sessions.get(accountName) !== state) return false;
    state.completedAt = null;
    state.retryAt = 0;
    synchronize(accountName, state);
    await state.work;
    return state.completedAt !== null;
  }

  return { connected, list, get, isReadyForAssignment, refreshAfterCleanup, forget, stop };
}
