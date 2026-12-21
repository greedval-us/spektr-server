import { logEvent } from '../shared/logger.ts';
import { createHash } from 'node:crypto';
import type grpc from '@grpc/grpc-js';
import type { TelegramSessionsDefinition, TelegramSessionsHandlers } from '../../.cache/grpc/spektr/v1/TelegramSessions.js';
import type { createServices } from '../runtime/services.js';
import type { createLoginStreams } from './session-login.ts';
import { cleanupReply } from './cleanup.ts';
import { failure } from '../errors.js';
import { positiveId } from '../request-validation.js';
import { telegramConfig } from '../config/telegram.js';
import { targetHandlers } from './target-handlers.ts';
import { boundedPage, streamMatch } from './match-pages.js';
import { catalogHandlers } from './catalog-handlers.ts';
import { participationError, type requireAuthorization, unary, validField } from './rpc.ts';

// grpc-js registers handlers by their lower camel case aliases. Discard the
// open string index so adding an RPC also requires an implementation here.
export type ServiceHandlers = {
  [K in keyof TelegramSessionsHandlers as string extends K ? never :
    K extends string ? Uncapitalize<K> : never]: TelegramSessionsHandlers[K]
};

export type Handlers = ReturnType<typeof createServices>['handlers'];
export type Secured = ReturnType<typeof secureWith>;

function secureWith(authorize: ReturnType<typeof requireAuthorization>, activity: Handlers['activity']) {
  return function secured<Req, Res>(
    invoke: (request: Req, viewer: string, call: grpc.ServerUnaryCall<Req, Res>) => Res | Promise<Res>,
    formatError?: typeof participationError,
  ): grpc.handleUnaryCall<Req, Res> {
    return unary(async (call: grpc.ServerUnaryCall<Req, Res>) => {
      const viewer = await authorize(call);
      // Authorization can wait for the database after the caller has gone away.
      if (call.cancelled) throw failure('CANCELLED');
      const reply = await invoke(call.request, viewer, call);
      // A committed command must not be retried because its audit sink is unavailable.
      if (activity) await activity.record(viewer, call.getPath(), call.request).catch(() => logEvent('workspace.audit.failed'));
      return reply;
    }, formatError);
  };
}

export function sessionHandlers(
  handlers: Handlers,
  authorize: ReturnType<typeof requireAuthorization>,
  logins: ReturnType<typeof createLoginStreams>,
  service: TelegramSessionsDefinition,
): ServiceHandlers {
  const serializePage = service.ListMatches.responseSerialize;

  const secured = secureWith(authorize, handlers.activity);

  return {
    saveReview: secured((request, viewer) => handlers.reviews.save(viewer, request)),
    previewRules: secured(request => handlers.ruleTester.preview(request)),
    getDictionary: secured(() => handlers.dictionary.read()),
    saveDictionaryEntry: secured(request => handlers.dictionary.save(request)),
    readDictionaryPart: secured(({ hash = '', offset = 0 }) => handlers.dictionary.readPart(hash, offset)),
    readMatchAlerts: secured(({ afterId = '' }, viewer) => handlers.activity.matchAlerts(viewer, afterId)),
    getActivity: secured((_request, viewer) => handlers.activity.list(viewer)),
    setPreferences: secured((request, viewer) => handlers.activity.preferences(viewer, request)),
    requestBackup: secured(() => handlers.activity.backup()),
    ping: secured(() => ({})),
    readConversation: secured(request => handlers.conversation.page(request)),
    resolveMatchLink: secured(request => handlers.conversation.resolveLink(request)),
    readAvatar: secured(request => handlers.conversation.avatar(request)),
    readAttachment: secured(request => handlers.conversation.attachment(request)),
    listMatches: secured(async (request, viewer) => boundedPage(await handlers.matchFeed.list(request, viewer), serializePage)),
    streamMatch: streamMatch(authorize, handlers.matchFeed, serializePage),
    getMatchUnreadCount: secured((_request, viewer) => handlers.matchViews.count(viewer)),
    getFilteredMatchUnreadCount: secured((request, viewer) => handlers.matchFeed.countUnread(request, viewer)),
    markFilteredMatchesViewed: secured((request, viewer) => handlers.matchFeed.markFiltered(request, viewer)),
    markMatchesViewed: secured(({ ids = [] }, viewer) => handlers.matchViews.mark(viewer, { ids })),
    markMatchesUnread: secured(({ ids = [] }, viewer) => handlers.matchViews.unmark(viewer, { ids })),
    ...catalogHandlers(handlers, secured, authorize, service),
    ...targetHandlers(handlers, secured),
    createSession: logins.handle,
    connectSession: secured(({ accountName = '' }) => {
      if (!validField(accountName, telegramConfig.maxAccountNameLength)) throw failure('INVALID_ARGUMENT');
      return handlers.connect({ accountName });
    }),
    deleteSession: secured(() => { throw failure('FAILED_PRECONDITION'); }),
    deleteSessionChecked: secured(({ accountName = '', expectedRevision = '' }) =>
      handlers.remove({ accountName, expectedRevision })),
    listSessions: secured(async ({ knownVersion }) => {
      const page = await handlers.listSessions();
      if (knownVersion === undefined) return page;
      const version = createHash('sha256').update(JSON.stringify(page.sessions)).digest('base64url');
      return version === knownVersion ? { sessions: [], version } : { ...page, version };
    }),
    listSessionErrors: secured(request => handlers.listSessionErrors(request)),
    previewSessionCleanup: secured(() => { throw failure('FAILED_PRECONDITION'); }),
    previewSessionCleanupChecked: secured(({ accountName = '', expectedUserId = '' }) =>
      handlers.cleanup.preview({ accountName, expectedUserId })),
    cleanSession: secured(async ({ accountName = '', previewId = '' }) =>
      cleanupReply(await handlers.cleanup.start({ accountName, previewId }))),
    getSessionCleanup: secured(async ({ accountName = '', ...request }) =>
      cleanupReply(await handlers.cleanup.status({ ...request, accountName }))),
    setParticipation: secured(() => { throw failure('FAILED_PRECONDITION'); }),
    setParticipationChecked: secured(request => {
      const { accountName = '', expectedUserId = '', enabled } = request;
      positiveId(expectedUserId);
      if (typeof enabled !== 'boolean' || !validField(accountName, telegramConfig.maxAccountNameLength)) {
        throw failure('INVALID_ARGUMENT');
      }
      return handlers.setParticipation({ ...request, accountName, expectedUserId, enabled });
    }, participationError),
  };
}
