export type Identity = { accountName: string; userId: string; chatId: string };
export type Setting = Identity & { ignoreEdits: boolean; mode: string; revision: string };
export const sourcePageSize = 50;
export type Source = Setting & {
  accessStatus: string;
  dueReplies: number; recovering: number; nextReplyAt: string; replyReasons: Record<string, number>;
  historyCursor: string; conflict: boolean; title: string; paused: boolean; scenario: string; pending: number; exhausted: number;
};
export type Command = Identity & { revision: string; action: string };
export interface SourceStore {
  list(search: string, offset: number): Promise<Source[]>;
  settings(): Promise<Setting[]>;
  change(input: Command): Promise<void>;
}
