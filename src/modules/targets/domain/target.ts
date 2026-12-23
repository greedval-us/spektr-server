import type { targetListStatus } from '../../../contracts/targets.js';

export type TargetStatus = (typeof targetListStatus)[keyof typeof targetListStatus];
export type Session = { accountName: string; userId: string };
export type JoinWork = { id: string; accountName: string; previousAccount?: string | null; readOnly?: boolean };
export type ParsedReference = { kind: 'username' | 'invite_hash'; value: string };
export type BatchEntry = ParsedReference & { ordinal: number };
export type TargetReference = { kind: ParsedReference['kind'] | 'chat_id'; value: string; chatId: string };
export type Inspection = { status: 'joined' | 'not_joined'; chatId: string };
export type Membership = { chatId: string; owner: Session | null };

export type TargetRow = {
  existing?: boolean;
  id: string;
  status: TargetStatus;
  account: string | null;
  target_kind: TargetReference['kind'];
  target_value: string;
  title: string | null;
  chat_id: string | null;
  next_join_at: Date | null;
  join_failures: number;
  failure_reason: string | null;
};

export type Target = {
  id: string;
  reference: string;
  accountName: string;
  status: TargetStatus;
  chatId: string;
  attemptCount?: number;
  failureReason?: string;
  nextAttemptAt?: string;
  nextCheckAt?: string;
};

const knownCodes = [
  'ABORTED', 'ALREADY_EXISTS', 'CANCELLED', 'DEADLINE_EXCEEDED', 'FAILED_PRECONDITION',
  'INVALID_ARGUMENT', 'NOT_FOUND', 'PERMISSION_DENIED', 'RESOURCE_EXHAUSTED', 'UNAVAILABLE',
] as const;
export type OperationError = {
  code: typeof knownCodes[number];
  retryable?: boolean | undefined;
  retryAfterSeconds?: number | undefined;
  accountAtCapacity?: boolean | undefined;
};
export const operationCodes: ReadonlySet<string> = new Set(knownCodes);

export function isOperationError(value: unknown): value is OperationError {
  return value !== null && typeof value === 'object' && 'code' in value &&
    typeof value.code === 'string' && operationCodes.has(value.code) &&
    (!('accountAtCapacity' in value) || value.accountAtCapacity === undefined || typeof value.accountAtCapacity === 'boolean') &&
    (!('retryable' in value) || value.retryable === undefined || typeof value.retryable === 'boolean') &&
    (!('retryAfterSeconds' in value) || value.retryAfterSeconds === undefined ||
      (typeof value.retryAfterSeconds === 'number' && Number.isFinite(value.retryAfterSeconds)));
}

export function targetReference(row: TargetRow): TargetReference {
  return { kind: row.target_kind, value: row.target_value, chatId: row.chat_id ?? '' };
}
