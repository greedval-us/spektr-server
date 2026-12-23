import type { SessionIdentity } from '../domain/session.ts';
import type { MembershipPublisher, MembershipSource } from '../ports/memberships.ts';

export type ScanDependencies = SessionIdentity & { monitor: MembershipSource; store: MembershipPublisher };
type ScanResult = 'published' | 'discarded' | 'offline' | { dialogError: unknown };

// A complete scan is the only source of fresh membership. Push events merely
// request another scan and cannot establish or remove a membership.
export function createMembershipScan({ accountName, userId, monitor, store }: ScanDependencies) {
  let chatIds: ReadonlySet<string> | undefined;
  return async (current: () => boolean, requested: () => boolean): Promise<ScanResult> => {
    if (!current()) return 'offline';
    const startedAt = await store.identify(accountName, userId);
    if (!current()) return 'offline';
    const account = monitor.targetAccount(accountName);
    if (account.userId !== undefined && account.userId !== userId) return 'discarded';
    let rows;
    try { rows = await account.listMemberships(requested); }
    catch (dialogError) { return { dialogError }; }
    if (!current()) return 'offline';
    const published = await store.replace(accountName, userId, rows, startedAt);
    if (!current()) return 'offline';
    if (!published) return 'discarded';
    const prior = chatIds;
    chatIds = new Set(rows.map(row => row.chatId));
    if (prior && rows.some(row => !prior.has(row.chatId))) account.wakeReader?.();
    return 'published';
  };
}
