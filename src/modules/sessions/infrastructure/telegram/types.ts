import type { CleanupDialog as PreviewDialog } from '../../ports/cleanup.ts';
import type { Api } from 'teleproto';
import type { SupervisionConfig } from '../../../../config/supervision.ts';
import type { SessionEntry, SessionIdentity } from '../../domain/session.ts';
import type { RecordTelegramError } from '../../ports/telegram-journal.ts';
import type { MessageHandlerOptions, ReaderOptions } from '../../../matches/infrastructure/telegram/types.ts';
import type { CollectionPressure } from '../../../matches/application/write-load.ts';
import type { DiscussionStore, HistoryStore, UnreadWaitStore } from '../../../matches/ports/history.ts';

export type AcquireKey = (keyId: string, onLost: () => void) => NonNullable<SessionEntry['keyLock']>;
export type AccountUpdateOptions = {
  pressure?: Pick<CollectionPressure, 'paused' | 'wait' | 'live' | 'resources'>;
  onMessage: MessageHandlerOptions['onMessage'];
  shouldRead?: MessageHandlerOptions['shouldRead'];
  commentsEnabled?(name: string, user: string, id: string): boolean;
  canReadChat?: MessageHandlerOptions['canReadChat'];
  unreadWaits?: UnreadWaitStore;
  discussionStore?: DiscussionStore;
  historyStore?: HistoryStore;
  supervision?: SupervisionConfig;
  onRevoked?(name: string): void;
  unreadTiming?: ReaderOptions['schedule'];
  recordError?: RecordTelegramError;
  onMembershipChange?(identity: SessionIdentity): void;
};
export interface UpdateLifecycle {
  isStopping(): boolean;
  active(entry: SessionEntry): boolean;
  close(entry: SessionEntry): Promise<void>;
}
export type CleanupDialog = PreviewDialog & {
  inputEntity: Api.TypeInputPeer;
  left: boolean;
};
