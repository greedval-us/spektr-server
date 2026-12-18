import type {
  JoinWork, OperationError, ParsedReference, Session, TargetRow, TargetStatus,
} from '../domain/target.ts';

export type Page = { beforeId?: string; limit?: number; search?: string; status?: string };
export type Scope = { category: 'joined' | 'waiting'; accountName: string };
export type Removal =
  | { id: string; expectedAccountName?: string; expectedChatId?: string }
  | { accountName: string; chatId: string; expectedUserId: string };
export type RemovalResult = { id: string; status: TargetStatus };
// A failed transaction can be retried only after a definite rollback. A
// deadlock gives no safe partition hints, whereas business conflicts do.
export type PendingBatch = (ParsedReference & { id: string; existing?: boolean })[] | { reconcile: ParsedReference[] } | null;

export type TargetPage = { rows: TargetRow[]; nextBeforeId: string };

export interface TargetQueries {
  page(request: Page, scope?: Scope): Promise<TargetPage>;
}

type Coverage = { chatId?: string; owner?: Session | null; sessionNames: string[] | null };

interface Evidence {
  cover(row: TargetRow, evidence: Coverage): Promise<TargetRow | null>;
  cancelRemovedAlias(row: TargetRow, chatId: string | null): Promise<boolean>;
}

export interface ImportedTarget extends Evidence {
  requestRecheck(id: string): Promise<void>;
  reopen(row: TargetRow): Promise<TargetRow>;
}

export interface TargetCommands {
  import<T>(reference: ParsedReference, run: (store: ImportedTarget, row: TargetRow) => Promise<T>): Promise<T>;
  retry(id: string): Promise<TargetRow>;
  remove(request: Removal): Promise<RemovalResult>;
}

export interface ClaimedJoin {
  confirmedApproval(): Promise<boolean>;
  save(status: TargetStatus, chatId: string | null, submitted?: boolean): Promise<TargetRow>;
  reserveAttempt: (() => Promise<boolean>) | undefined;
  recordError(error: OperationError): Promise<void>;
}

// One execution context per locked target. Callers cannot obtain a detached
// connection, unlock early or reserve a different target on the same scope.
export interface LockedTarget extends Evidence {
  readonly signal: AbortSignal;
  lockInspection(kind: string): Promise<void>;
  lockAccount(name: string): Promise<void>;
  claim(userId: string, inspecting: boolean): Promise<TargetRow>;
  claimed(row: TargetRow, userId: string): ClaimedJoin;
  recordError(row: TargetRow, error: OperationError): Promise<void>;
  mayInspect(session: Session): Promise<boolean>;
  noteLimit(session: Session, error: unknown): Promise<void>;
  offlineUnknown(names: string[], chatId: string): Promise<boolean>;
  defer(row: TargetRow, chatId: string, sessions: Session[]): Promise<TargetRow | null>;
  hasOtherApproval(chatId: string): Promise<boolean>;
  releaseAlias(chatId: string): Promise<void>;
  confirmJoined(chatId: string): Promise<TargetRow>;
}

export interface JoinRepository {
  withLocks<T>(work: JoinWork, run: (store: LockedTarget) => Promise<T>): Promise<T>;
}
