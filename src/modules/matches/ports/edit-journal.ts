import type { Reply } from './history.ts';

export type RecordedEdit = { token: string; item: Reply };

export interface EditJournal {
  record(userId: string, item: Reply, ready: boolean): Promise<string>;
  retry(token: string): Promise<void>;
  pending(userId: string, limit: number): Promise<RecordedEdit[]>;
  acknowledge(tokens: string[]): Promise<void>;
}
