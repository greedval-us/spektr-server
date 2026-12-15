import type { Membership, MembershipPage, MembershipQuery } from '../domain/membership.ts';
import type { SessionIdentity } from '../domain/session.ts';

export interface MembershipPublisher {
  identify(accountName: string, userId: string): Promise<string>;
  replace(accountName: string, userId: string, rows: readonly Membership[], startedAt?: string | null): Promise<boolean>;
}

export type MembershipReader = (query: MembershipQuery) => Promise<MembershipPage>;

export interface MembershipSource {
  targetAccount(accountName: string): {
    readonly userId: string;
    listMemberships(requested: () => boolean): Promise<readonly Membership[]>;
    wakeReader?(): void;
  };
}

export type Schedule = (delayMs: number, run: () => void) => () => void;

export type MembershipDetails = {
  membership: Membership;
  description?: string;
  participantCount?: number;
  role?: string;
  forum?: boolean;
  verified?: boolean;
};

type StoredDetails = MembershipDetails & { updatedAt: string };
export interface DetailsStore {
  read(accountName: string, chatId: string, userId?: string): Promise<StoredDetails>;
  save(accountName: string, userId: string, details: MembershipDetails): Promise<StoredDetails>;
}

export interface MembershipMonitor extends MembershipSource {
  connectedSessions(): SessionIdentity[];
  targetAccount(accountName: string): ReturnType<MembershipSource['targetAccount']> & {
    getMembershipDetails(chatId: string): Promise<MembershipDetails>;
  };
}

export type MembershipPorts = {
  monitor: MembershipMonitor;
  store: MembershipPublisher & { list: MembershipReader };
  detailsStore: DetailsStore;
  now?: () => number;
  onSynchronized?(): void;
};
