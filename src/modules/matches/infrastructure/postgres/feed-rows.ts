import type { MatchObservation } from '../../../../../.cache/grpc/spektr/v1/MatchObservation.js';
import type { Discussion } from '../../domain/message.ts';

export type StoredItem = Omit<Required<MatchObservation>, 'postUrl' | 'commentUrl' | 'viewed' | 'chatKind' | '_chatKind'> & {
  sortKey?: string;
  chatId: string;
  messageId: string;
  chatKind: string | null;
  discussion: Discussion | null;
  sourceUsername: string | null;
  sourceKind: string | null;
  viewed: boolean | null;
};
export type StoredPage = {
  version: string; indexed: boolean; collections: string[] | null; has_more: boolean; items: StoredItem[];
};
export type Labels = {
  version: string; indexed: boolean; collections: string[]; labelsVersion: string;
};
export type Checkpoint = { revision: string; marks: string | bigint; last_id: string; count: string | bigint };
