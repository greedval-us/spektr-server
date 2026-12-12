import type { RemovalRetry } from '../domain/removal-policy.ts';
import type { OperationError, Session, TargetRow } from '../domain/target.ts';

export type RemovalJob = Readonly<Pick<TargetRow, 'target_kind' | 'target_value' | 'chat_id'> & {
  account: string;
  telegram_user_id: string;
  check_approval: boolean;
}>;
export interface RemovalStore {
  saveChatId(chatId: string): Promise<unknown>;
  clearApproval(): Promise<unknown>;
  complete(chatId: string): Promise<void>;
  reschedule(outcome: RemovalRetry): Promise<void>;
}

export type SharedChat = { chatId: string; pair: [Session, Session] };
export interface SharedChatStore {
  transfer(from: Session, to: Session): Promise<void>;
  forget(member: Session): Promise<void>;
  noteLimit(member: Session, error: OperationError): Promise<void>;
}
