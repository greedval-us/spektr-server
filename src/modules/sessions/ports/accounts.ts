import type { SessionIdentity } from '../domain/session.ts';

export interface SessionFiles {
  pendingRemoval(): Promise<boolean>;
  exists(): Promise<boolean>;
  snapshot(removing?: boolean): Promise<{ revision: string; session: string } | null>;
  matches(session: string): Promise<boolean>;
  save(session: string): Promise<void>;
  discard(): Promise<void>;
  markRemoval(): Promise<void>;
  finishRemoval(): Promise<void>;
}

export interface SessionStorage {
  filesFor(name: string): SessionFiles;
  listNames(state?: 'saved' | 'removing'): Promise<string[]>;
}

export type RemovalCounts = { coveredCount: number; queuedCount: number; needsInviteCount: number };
export type RemovedSession = RemovalCounts & { accountName: string };
export interface SessionRemovalPorts {
  prepareRemoval(accountName: string): Promise<void>;
  withRemovalLock(session: string, remove: (check: () => void) => Promise<RemovedSession>): Promise<RemovedSession>;
  removeData(name: string, remaining: string[]): Promise<RemovalCounts>;
}

export type Participation = { accountName: string; expectedUserId: string; enabled: boolean };
export type SessionStatus = SessionIdentity & { connected: boolean; acceptsJoins: boolean };
export type LoginRequest = {
  accountName: string; phoneNumber: string; signal: AbortSignal;
  ask(kind: 'PHONE_CODE' | 'EMAIL_ADDRESS' | 'EMAIL_CODE' | 'PASSWORD'): Promise<string>;
};
export type Credentials = { apiId: number; apiHash: string };
export interface SessionPorts extends SessionRemovalPorts {
  storage: SessionStorage;
  authorize(request: LoginRequest & Credentials): Promise<string>;
  connect(account: { name: string; session: string; isSaved: () => Promise<boolean> }): Promise<SessionIdentity>;
  changeParticipation(request: Participation): Promise<SessionStatus>;
}
