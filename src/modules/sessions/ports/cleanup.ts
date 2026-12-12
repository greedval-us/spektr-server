import type { cleanupStatuses } from '../../../contracts/transport.js';

export type CleanupProgress = {
  accountName: string;
  status: keyof typeof cleanupStatuses;
  jobId?: string;
  total?: number;
  removed?: number;
  skipped?: number;
  failed?: number;
  remainingDialogs?: number;
  unresolvedRequests?: number;
  reason?: string;
  retryAfterSeconds?: number;
  verified?: boolean;
};

export type CleanupDialog = {
  peerId: string;
  kind: 'private' | 'group' | 'channel' | 'supergroup';
  topId: number;
  owned: boolean;
  unsupported: boolean;
};
export type DialogOutcome = 'failed' | 'blocked' | 'removed' | 'left';

export interface DialogCleanup<D extends CleanupDialog> {
  list(check?: () => void): Promise<D[]>;
  remove(dialog: D, topId: number, check: () => void): Promise<Exclude<DialogOutcome, 'failed'>>;
}

export interface CleanupLease {
  check(): void;
  record(peerId: string, outcome: DialogOutcome, code?: string): Promise<void>;
  finish(result: {
    live: CleanupDialog[] | null; reason: string; retryAfterSeconds: number; incomplete: boolean;
  }): Promise<void>;
  release(): Promise<void>;
}

export type CleanupJob<D extends CleanupDialog> = {
  accountName: string;
  plan: { dialogs: D[]; userId: string };
  cleanup: DialogCleanup<D>;
  lease: CleanupLease;
  refreshMemberships(account: string, userId: string): Promise<boolean>;
  isCurrent(): boolean;
};

export interface CleanupServicePorts<D extends CleanupDialog, Progress extends { status?: string; retryAfterSeconds?: number }> {
  monitor: { targetAccount(name: string): { userId: string; cleanup: DialogCleanup<D> } };
  store: {
    begin(accountName: string, userId: string, confirmationId: string, dialogs: D[]): Promise<CleanupLease>;
    status(accountName: string, jobId: string): Promise<Progress>;
    recover(accountName: string): Promise<void>;
  };
  refreshMemberships: CleanupJob<D>['refreshMemberships'];
  now?: () => number;
}
