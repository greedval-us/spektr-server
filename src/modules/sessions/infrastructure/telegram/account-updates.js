// @ts-check
/** @import { AccountUpdateOptions, UpdateLifecycle } from './types.ts' */
/** @import { MessageEntry } from '../../../matches/infrastructure/telegram/types.ts' */
import { logEvent } from '../../../../shared/logger.ts';
import { Api } from 'teleproto';
import { EditedMessageEvent, Raw } from 'teleproto/events';
import { MessageEvents } from './message-events.ts';
import { unreadSchedule } from '../../../../config/telegram.js';
import { invalidSession } from '../../../../telegram/monitor-error.js';
import { createDiscussionUpdates } from '../../../matches/infrastructure/telegram/discussion-updates.js';
import { createMessageHandler } from '../../../matches/infrastructure/telegram/incoming-messages.js';
import { listenForMembershipChanges } from './membership-updates.js';
import { createUnreadHistory } from '../../../matches/infrastructure/telegram/unread-history.js';
import { startUnreadReader } from '../../../matches/infrastructure/telegram/unread-reader.js';

/** @param {AccountUpdateOptions} options @param {UpdateLifecycle} lifecycle */
export function createAccountUpdates({ onMessage, unreadWaits, discussionStore, historyStore, recordError, onMembershipChange, onRevoked,
  commentsEnabled = () => true, shouldRead = () => true, canReadChat = () => true, unreadTiming = unreadSchedule }, { active, isStopping, close }) {
  const messages = createMessageHandler({ deferred: historyStore?.deferred, onMessage, shouldRead, canReadChat, isStopping });

  // Subscribe before the handshake so early messages wait for identity verification.
  /** @param {MessageEntry} entry */
  function listen(entry) {
    const { client, name } = entry;
    client.onError = async error => {
      if (!entry.userId || isStopping() || entry.closing) return;
      if (client.updates.authorizationError) onRevoked?.(name);
      await recordError?.({ operation: 'updates', accountName: name, userId: entry.userId, error: client.updates.authorizationError ?? error });
      if (client.updates.authorizationError) {
        logEvent('telegram.authorization.lost', { accountName: name });
        await close(entry).catch(() => logEvent('session.close.failed', { accountName: name }));
      } else {
        logEvent('telegram.client.failed', { accountName: name });
      }
    };
    client.addEventHandler(event => messages.receive(entry, {
      message: event.message, edited: event instanceof EditedMessageEvent,
    }), new MessageEvents({}));
    if (discussionStore) {
      const discussions = createDiscussionUpdates();
      entry.discussions = discussions;
      client.addEventHandler(/** @param {Api.UpdateEditChannelMessage} update */ update => {
        if (shouldRead() && discussions.postUpdated(update.message)) entry.reader?.wake();
      }, new Raw({ types: [Api.UpdateEditChannelMessage] }));
    }
  }

  /** @param {MessageEntry} entry */
  function start(entry) {
    const { client, name, userId, discussions } = entry;
    if (!userId) throw invalidSession();
    if (onMembershipChange) {
      listenForMembershipChanges(client, userId, () => {
        if (active(entry)) onMembershipChange({ accountName: name, userId });
      });
    }
    if (!unreadWaits) return;
    const scan = createUnreadHistory(client, {
      account: name, userId, discussionStore, historyStore, health: entry.health,
      commentsEnabled: id => commentsEnabled(name, userId, id),
      canReadChat: chatId => canReadChat(name, userId, chatId),
      getHintedPosts: discussions?.hintedPosts, rememberRestrictedThread: discussions?.rememberThread,
    });
    entry.reader = startUnreadReader({
      userId, waits: unreadWaits, scan, health: entry.health,
      isActive: () => active(entry) && shouldRead(),
      processMessage: (...args) => messages.processMessage(entry, ...args),
      schedule: client.scheduleRequest ? { ...unreadTiming, requestGapMs: 0 } : unreadTiming,
    });
  }

  return { listen, start, drain: messages.drain };
}
