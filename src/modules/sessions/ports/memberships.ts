import type { Membership, MembershipPage, MembershipQuery } from '../domain/membership.ts';

export interface MembershipPublisher {
  identify(accountName: string, userId: string): Promise<string>;
  replace(accountName: string, userId: string, rows: readonly Membership[], startedAt?: string | null): Promise<boolean>;
}

export type MembershipReader = (query: MembershipQuery) => Promise<MembershipPage>;

export interface MembershipSource {
  targetAccount(accountName: string): {
    readonly userId: string;
    listMemberships(): Promise<readonly Membership[]>;
    wakeReader?(): void;
  };
}

export type Schedule = (delayMs: number, run: () => void) => () => void;
