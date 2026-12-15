import type { MembershipPorts } from './ports/memberships.ts';
import type { MembershipQuery } from './domain/membership.ts';
import type { SessionIdentity } from './domain/session.ts';
import { createMembershipDetailsReader } from './application/membership-details.ts';
import { MembershipSync } from './application/membership-sync.ts';
import { scheduleMembershipScan } from './infrastructure/membership-timer.ts';
import { membershipTiming } from './domain/membership-timing.ts';

type MembershipRequest = Omit<MembershipQuery, 'userId'> & { refresh?: boolean };

export function createMembershipService({ monitor, store, detailsStore, now = Date.now, onSynchronized = () => {} }: MembershipPorts) {
  const sessions = new Map<string, MembershipSync>();
  const pending = new Set<Promise<unknown>>();
  const readDetails = createMembershipDetailsReader({ monitor, store: detailsStore, now });
  let stopping = false;

  function onlineUser(accountName: string) {
    return monitor.connectedSessions().find(session => session.accountName === accountName)?.userId;
  }

  function sessionState(accountName: string, userId: string) {
    let state = sessions.get(accountName);
    if (!state || state.userId !== userId) {
      state = new MembershipSync({ accountName, userId, monitor, store, now, onSynchronized, schedule: scheduleMembershipScan,
        predecessor: state?.stop(), isOnline: () => !stopping && onlineUser(accountName) === userId });
      sessions.set(accountName, state);
    }
    return state;
  }

  function connected({ accountName, userId }: SessionIdentity) {
    if (!stopping) sessionState(accountName, userId).ensureFresh();
  }

  function changed({ accountName, userId }: SessionIdentity) {
    if (stopping || onlineUser(accountName) !== userId) return;
    sessionState(accountName, userId).notify();
  }

  function isReadyForAssignment(online: SessionIdentity[], force = false) {
    if (stopping) return false;
    const current = new Map(monitor.connectedSessions().map(s => [s.accountName, s.userId]));
    if (current.size !== online.length || online.some(s => current.get(s.accountName) !== s.userId)) return false;
    let ready = true;
    for (const { accountName, userId } of online) {
      if (!sessionState(accountName, userId).ensureFresh(force)) ready = false;
    }
    return ready;
  }

  async function list({ accountName, refresh = false, ...filters }: MembershipRequest) {
    const online = onlineUser(accountName);
    const state = online ? sessionState(accountName, online) : sessions.get(accountName);
    const page = await store.list({ ...filters, accountName, userId: state?.userId });
    if (onlineUser(accountName) !== online || sessions.get(accountName) !== state) {
      throw Object.assign(new Error('Session changed while reading memberships.'), { code: 'ABORTED' });
    }
    if (!online || !state) return { ...page, syncState: 'offline' };
    if (!stopping) {
      if (refresh) state.requestRefresh();
      else if (!page.syncedAt || !membershipTiming.isFresh(now(), Date.parse(page.syncedAt))) state.ensureFresh(true);
    }
    return { ...page, syncState: state.status };
  }

  function stop() {
    stopping = true;
    return Promise.allSettled([...pending, ...Array.from(sessions.values(), state => state.stop())]);
  }

  async function forget(accountName: string) {
    const state = sessions.get(accountName);
    sessions.delete(accountName);
    await state?.stop();
  }

  function get({ accountName, chatId }: { accountName: string; chatId: string }) {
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

  async function refreshAfterCleanup(accountName: string, userId: string) {
    if (stopping || onlineUser(accountName) !== userId) return false;
    return sessionState(accountName, userId).refreshAfterCleanup();
  }

  function status(name: string, userId: string) {
    const state = sessions.get(name);
    return state?.userId === userId ? state.status : 'offline';
  }

  return { connected, changed, list, get, isReadyForAssignment, refreshAfterCleanup, forget, stop, status };
}
