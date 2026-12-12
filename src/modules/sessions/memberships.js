import { createMembershipDetailsReader } from './application/membership-details.js';
import { MembershipSync } from './application/membership-sync.ts';
import { scheduleMembershipScan } from './infrastructure/membership-timer.ts';
import { telegramConfig } from '../../config/telegram.js';

const freshnessMs = telegramConfig.membershipFreshnessMs;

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
      state = new MembershipSync({ accountName, userId, monitor, store, now, onSynchronized, schedule: scheduleMembershipScan,
        predecessor: state?.stop(), isOnline: () => !stopping && onlineUser(accountName) === userId });
      sessions.set(accountName, state);
    }
    return state;
  }

  function connected({ accountName, userId }) {
    if (!stopping) sessionState(accountName, userId).ensureFresh();
  }

  function changed({ accountName, userId }) {
    if (stopping || onlineUser(accountName) !== userId) return;
    sessionState(accountName, userId).notify();
  }

  function isReadyForAssignment(online, force = false) {
    if (stopping) return false;
    const current = new Map(monitor.connectedSessions().map(s => [s.accountName, s.userId]));
    if (current.size !== online.length || online.some(s => current.get(s.accountName) !== s.userId)) return false;
    let ready = true;
    for (const { accountName, userId } of online) {
      if (!sessionState(accountName, userId).ensureFresh(force)) ready = false;
    }
    return ready;
  }

  async function list({ accountName, beforeId, limit, refresh = false, search, kind, capture }) {
    const online = onlineUser(accountName);
    const state = online ? sessionState(accountName, online) : sessions.get(accountName);
    const page = await store.list({ accountName, userId: state?.userId, beforeId, limit, search, kind, capture });
    if (onlineUser(accountName) !== online || sessions.get(accountName) !== state) {
      throw Object.assign(new Error('Session changed while reading memberships.'), { code: 'ABORTED' });
    }
    if (!online) return { ...page, syncState: 'offline' };
    if (refresh || !page.syncedAt || now() - Date.parse(page.syncedAt) >= freshnessMs) {
      if (!stopping) state.ensureFresh(true);
    }
    return { ...page, syncState: state.status };
  }

  function stop() {
    stopping = true;
    return Promise.allSettled([...pending, ...Array.from(sessions.values(), state => state.stop())]);
  }

  async function forget(accountName) {
    const state = sessions.get(accountName);
    sessions.delete(accountName);
    await state?.stop();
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
    if (stopping || onlineUser(accountName) !== userId) return false;
    return sessionState(accountName, userId).refreshAfterCleanup();
  }

  return { connected, changed, list, get, isReadyForAssignment, refreshAfterCleanup, forget, stop };
}
