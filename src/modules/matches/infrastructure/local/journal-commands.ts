import type { RecordedEdit } from '../../ports/edit-journal.ts';

export type Command =
  | { op: 'open' | 'close' }
  | { op: 'record'; token: string; userId: string; chatId: string; messageId: number; pts: number | null; parentId: number | null; rootId: number | null; ready: boolean }
  | { op: 'retry'; token: string }
  | { op: 'pending'; userId: string; limit: number }
  | { op: 'acknowledge'; tokens: string[] };

export type Response = RecordedEdit[][] | null;
