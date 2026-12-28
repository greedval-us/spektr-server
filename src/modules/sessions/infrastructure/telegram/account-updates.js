// @ts-check
/** @import { AccountUpdateOptions, UpdateLifecycle } from './types.ts' */
/** @import { MessageEntry } from '../../../matches/infrastructure/telegram/types.ts' */
import { logEvent } from '../../../../shared/logger.ts';
import { Api, utils } from 'teleproto';
import { EditedMessageEvent, Raw } from 'teleproto/events';
import { MessageEvents } from './message-events.ts';
import { discussionSchedule, unreadSchedule } from '../../../../config/telegram.js';
import { IdleChecks } from '../../../matches/domain/idle-checks.ts';
import { invalidSession } from '../../../../telegram/monitor-error.js';
import { createDiscussionUpdates } from '../../../matches/infrastructure/telegram/discussion-updates.js';
import { createMessageHandler } from '../../../matches/infrastructure/telegram/incoming-messages.js';
import { listenForMembershipChanges } from './membership-updates.js';
import { createUnreadHistory } from '../../../matches/infrastructure/telegram/unread-history.js';
import { startUnreadReader } from '../../../matches/infrastructure/telegram/unread-reader.js';

/** @param {AccountUpdateOptions} options @param {UpdateLifecycle} lifecycle */
export function createAccountUpdates({ onMessage, pressure, unreadWaits, discussionStore, historyStore, recordError, onMembershipChange, onRevoked,
  commentsEnabled = () => true, shouldRead = () => true, canReadChat = () => true, unreadTiming = unreadSchedule }, { active, isStopping, close }) {
  const messages = createMessageHandler({
    historyEnabled: Boolean(unreadWaits), deferred: historyStore?.deferred, pressure: pressure?.live,
    onMessage, shouldRead, canReadChat, isStopping,
  });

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
    client.addEventHandler(event => {
      const peer = event.message.peerId;
      if (peer instanceof Api.PeerChannel) entry.idleChecks?.changed(utils.getPeerId(peer));
      const update = event.originalUpdate;
      const editPts = update instanceof Api.UpdateEditMessage || update instanceof Api.UpdateEditChannelMessage
        ? update.pts : undefined;
      return messages.receive(entry, { message: event.message, edited: event instanceof EditedMessageEvent, editPts });
    }, new MessageEvents({}));
    if (discussionStore) {
      const discussions = createDiscussionUpdates();
      entry.discussions = discussions;
      client.addEventHandler(/** @param {Api.UpdateEditChannelMessage} update */ update => {
        if (!update.message.peerId || !shouldRead() || !discussions.postUpdated(update.message, update.pts)) return;
        const id = utils.getPeerId(update.message.peerId);
        if (entry.userId && canReadChat(name, entry.userId, id) && commentsEnabled(name, entry.userId, id)) {
          discussions.changed.add(id);
          if (discussions.changed.size > discussionSchedule.maxPendingPostUpdates) {
            const oldest = discussions.changed.values().next();
            if (!oldest.done) discussions.changed.delete(oldest.value);
          }
          entry.reader?.wake();
        }
      }, new Raw({ types: [Api.UpdateEditChannelMessage] }));
    }
  }

  /** @param {MessageEntry} entry */
  function start(entry) {
    const { client, name, userId, discussions } = entry;
    if (!userId) throw invalidSession();
    if (onMembershipChange || discussions) {
      listenForMembershipChanges(client, userId, () => {
        discussions?.accessChanged();
        if (onMembershipChange && active(entry)) onMembershipChange({ accountName: name, userId });
      });
    }
    if (!unreadWaits) return;
    const idleChecks = entry.idleChecks = new IdleChecks(unreadSchedule.idleIntervalsMs);
    if (historyStore) entry.monitoring = { startedAt: Math.floor(Date.now() / 1000) };
    const scan = createUnreadHistory(client, {
      onWindow: window => { entry.monitoring = window; },
      account: name, userId, discussionStore, historyStore, health: entry.health, idleChecks,
      commentsEnabled: id => commentsEnabled(name, userId, id),
      canReadChat: chatId => canReadChat(name, userId, chatId),
      ...(discussions && { changedDiscussions: discussions.changed }),
      getHintedPosts: discussions?.hintedPosts, rememberRestrictedThread: discussions?.rememberThread,
    });
    entry.reader = startUnreadReader({
      accountName: name, userId, waits: unreadWaits, scan, pressure, health: entry.health,
      isActive: () => active(entry) && shouldRead(),
      processMessage: (...args) => messages.processMessage(entry, ...args),
      schedule: client.scheduleRequest ? { ...unreadTiming, requestGapMs: 0 } : unreadTiming,
    });
  }

  return { listen, start, drain: messages.drain };
}
