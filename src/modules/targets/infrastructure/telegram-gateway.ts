import { discoverInviteOwner } from './telegram/invite-coverage.js';
import type { Session } from '../domain/target.ts';
import type { SharedChatAccount, TelegramAccount, TelegramGateway } from '../ports/accounts.ts';

export interface TelegramMonitor {
  connectedSessions(): Session[];
  targetAccount(name: string, signal: AbortSignal): TelegramAccount & SharedChatAccount;
}

export function telegramGateway(monitor: TelegramMonitor): TelegramGateway {
  return {
    account: (name, signal) => monitor.targetAccount(name, signal),
    discoverOwner: (reference, candidate, sessions, signal, checks) => discoverInviteOwner({
      reference, candidateName: candidate.accountName, monitor, sessions, signal, ...checks,
    }),
  };
}
