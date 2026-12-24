import { telegramRequestSchedule } from '../config/telegram.js';
import type { TelegramMonitor } from '../telegram/types.ts';
import type { SessionSupervisor } from '../modules/sessions/application/session-supervisor.ts';
import type { SessionStatus } from '../modules/sessions/ports/accounts.ts';
import type { Target } from '../modules/targets/domain/target.ts';
import { isRemovalResult, targetStatus } from '../contracts/targets.js';

type Sources = {
  supervisor: SessionSupervisor;
  monitor: Pick<TelegramMonitor, 'healthFor'>;
  hasRules(): boolean;
  membershipState(name: string, userId: string): string;
};

// Health belongs to a live Telegram identity. Never reuse it for a different saved snapshot.
export function sessionStatus({ supervisor, monitor, hasRules, membershipState }: Sources) {
  function session<T extends SessionStatus>(row: T) {
    const { accountName, userId } = row;
    const recovery = supervisor.status(accountName);
    if (!row.connected) {
      return { ...row, ...recovery, connectionState: recovery?.connectionState === 'online' ? 'offline' : recovery?.connectionState ?? 'offline' };
    }
    const health = monitor.healthFor(accountName, userId);
    return { ...row, connectionState: 'online', membershipState: membershipState(accountName, userId),
      ...health?.summary(hasRules()) };
  }

  function reading(account: string, id: string, userId?: string) {
    const health = monitor.healthFor(account, userId);
    if (!health) return 'offline';
    if (!hasRules()) return 'no_rules';
    if (health.waiting) return 'waiting';
    return health.reading(id);
  }

  function target(row: Target) {
    if (!row.accountName || isRemovalResult(row.status) || row.status === targetStatus.left) return row;
    const readingState = row.chatId ? reading(row.accountName, row.chatId) : 'unknown_peer';
    return { ...row, readingState };
  }

  function page<T extends SessionStatus>(items: T[]) {
    const rows = items.map(session);
    const requests = rows.reduce((sum, row) => sum + ('rpcActivity' in row ? row.rpcActivity?.hour ?? 0 : 0), 0);
    const schedulerUsagePercent = Math.round(requests * telegramRequestSchedule.globalGapMs / 36000);
    return rows.map(row => row.connected ? { ...row, schedulerUsagePercent } : row);
  }

  return { session, target, reading, page };
}
