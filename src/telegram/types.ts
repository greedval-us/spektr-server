import type { Api, TelegramClient } from 'teleproto';
import type { SessionEntry } from '../modules/sessions/domain/session.ts';
import type { AccountUpdateOptions, AcquireKey } from '../modules/sessions/infrastructure/telegram/types.ts';
import type { createTelegramMonitor } from './client.js';

export type Invoke = <R extends Api.AnyRequest>(request: R) => Promise<R['__response']>;
export type ScheduleRequest = <T>(send: (signal: AbortSignal) => Promise<T>, cancelled: AbortSignal | undefined,
  method: string, checkDispatch?: (() => void) | undefined) => Promise<T>;
export type TelegramConnection = TelegramClient & {
  scheduleRequest?: ScheduleRequest | undefined;
  withDispatchCheck?<T>(check: () => void, run: () => T): T;
};
export type RuntimeEntry = SessionEntry & { client: TelegramConnection };
export type ActiveEntry = RuntimeEntry & { userId: string };
export type AccountContext = {
  signal: AbortSignal | undefined;
  requireActive(): void;
  active(entry: RuntimeEntry): boolean;
  onMembershipChange: AccountUpdateOptions['onMembershipChange'];
};
export type RequestSchedule = { globalGapMs: number; accountGapMs: number };
export type RpcReporter = (method: string, error: unknown, retryAt?: string) => Promise<void> | void;
export type MonitorOptions = AccountUpdateOptions & {
  apiId?: number | undefined;
  apiHash?: string | undefined;
  requestSchedule?: RequestSchedule;
  acquireKey?: AcquireKey;
};
export type AccountConnection = { name: string; session: string; isSaved?: () => Promise<boolean> };
export type TelegramMonitor = ReturnType<typeof createTelegramMonitor>;
