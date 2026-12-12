import type { DetailsStore, MembershipMonitor } from '../ports/memberships.ts';

type ReaderPorts = { monitor: MembershipMonitor; store: DetailsStore; now: () => number };
type ReadArguments = [accountName: string, chatId: string, userId: string | undefined, online: boolean, checkCurrent: () => void];

export function createMembershipDetailsReader({ monitor, store, now }: ReaderPorts) {
  const requests = new Map<string, ReturnType<typeof read>>();
  const retryAt = new Map<string, number>();

  async function read(...[accountName, chatId, userId, online, checkCurrent]: ReadArguments) {
    const cached = await store.read(accountName, chatId, userId);
    checkCurrent();
    if (!online || !userId || now() < (retryAt.get(userId) ?? 0)) return { ...cached, source: 'cached' };
    retryAt.delete(userId);
    let details;
    try {
      details = await monitor.targetAccount(accountName).getMembershipDetails(chatId);
    } catch (error) {
      checkCurrent();
      if (error && typeof error === 'object' && 'retryAfterSeconds' in error &&
          typeof error.retryAfterSeconds === 'number' && error.retryAfterSeconds > 0) {
        retryAt.set(userId, now() + error.retryAfterSeconds * 1000);
      }
      // Membership can disappear while Telegram is responding, e.g. during session cleanup.
      const latest = await store.read(accountName, chatId, userId);
      checkCurrent();
      return { ...latest, source: 'cached' };
    }
    checkCurrent();
    const saved = await store.save(accountName, userId, details);
    checkCurrent();
    return { ...saved, source: 'live' };
  }

  return function get(...[accountName, chatId, userId, online, checkCurrent]: ReadArguments) {
    const key = JSON.stringify([accountName, chatId, userId, online]);
    const current = requests.get(key);
    if (current) return current;
    const request = read(accountName, chatId, userId, online, checkCurrent).finally(() => requests.delete(key));
    requests.set(key, request);
    return request;
  };
}
