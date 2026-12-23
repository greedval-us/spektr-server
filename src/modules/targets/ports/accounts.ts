import type { Inspection, Membership, Session, TargetReference } from '../domain/target.ts';

type JoinResult =
  | { status: 'deferred' }
  | { status: 'joined' | 'awaiting_approval'; chatId: string; alreadyMember?: boolean };

export interface TelegramAccount {
  readonly userId: string;
  inspect(reference: TargetReference): Promise<Inspection>;
  join(reference: TargetReference, reserve?: () => Promise<boolean>): Promise<JoinResult>;
}

export interface DepartureAccount extends Pick<TelegramAccount, 'userId' | 'inspect'> {
  leaveGroup(chatId: string, before?: () => Promise<boolean | void>):
    Promise<'blocked' | 'owner' | 'left' | 'absent' | 'retained'>;
}

export interface SharedChatAccount extends Pick<DepartureAccount, 'userId' | 'leaveGroup'> {
  hasMembership(chatId: string): Promise<boolean>;
}

export interface MembershipDirectory {
  online(fallback?: Session): Session[];
  savedAndOnline(online: Session[]): Promise<string[] | null>;
  assignmentProbes?(online: Session[]): Session[] | null;
  ready(online: Session[], force?: boolean): boolean;
  refresh?(session: Session): void;
}

export interface InviteChecks {
  canInspect(session: Session): Promise<boolean>;
  onRateLimit(session: Session, error: unknown): Promise<void>;
}

export interface TelegramGateway {
  account(name: string, signal: AbortSignal): TelegramAccount;
  discoverOwner(reference: TargetReference, candidate: Session, sessions: Session[],
    signal: AbortSignal, checks: InviteChecks): Promise<Membership>;
}
