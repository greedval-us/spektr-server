import { discoverInviteOwner } from './telegram/invite-coverage.js';
import type { Session } from '../domain/target.ts';
import type { DepartureAccount, TelegramAccount, TelegramGateway } from '../ports/accounts.ts';

export interface TelegramMonitor {
  connectedSessions(): Session[];
  targetAccount(name: string, signal: AbortSignal): TelegramAccount & DepartureAccount;
}

export function telegramGateway(monitor: TelegramMonitor): TelegramGateway {
  return {
    account: (name, signal) => monitor.targetAccount(name, signal),
    discoverOwner: (reference, candidate, sessions, signal, checks) => discoverInviteOwner({
      reference, candidateName: candidate.accountName, monitor, sessions, signal, ...checks,
    }),
  };
}
