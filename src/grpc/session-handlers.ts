import type grpc from '@grpc/grpc-js';
import type { TelegramSessionsDefinition, TelegramSessionsHandlers } from '../../.cache/grpc/spektr/v1/TelegramSessions.js';
import type { createServices } from '../runtime/services.js';
import type { createLoginStreams } from './session-login.js';
import { cleanupReply } from './cleanup.ts';
import { failure } from '../errors.js';
import { positiveId } from '../request-validation.js';
import { telegramConfig } from '../config/telegram.js';
import { targetHandlers } from './target-handlers.js';
import { boundedPage, streamMatch } from './match-pages.js';
import { catalogHandlers } from './catalog-handlers.js';
import { participationError, type requireAuthorization, unary, validField } from './rpc.js';

// grpc-js registers handlers by their lower camel case aliases. Discard the
// open string index so adding an RPC also requires an implementation here.
type ServiceHandlers = {
  [K in keyof TelegramSessionsHandlers as string extends K ? never :
    K extends string ? Uncapitalize<K> : never]: TelegramSessionsHandlers[K]
};

export function sessionHandlers(
  handlers: ReturnType<typeof createServices>['handlers'],
  authorize: ReturnType<typeof requireAuthorization>,
  logins: ReturnType<typeof createLoginStreams>,
  service: TelegramSessionsDefinition,
): ServiceHandlers {
  const serializePage = service.ListMatches.responseSerialize;

  function secured<Req, Res>(
    invoke: (request: Req, viewer: string, call: grpc.ServerUnaryCall<Req, Res>) => Res | Promise<Res>,
    formatError?: typeof participationError,
  ): grpc.handleUnaryCall<Req, Res> {
    return unary(async (call: grpc.ServerUnaryCall<Req, Res>) => {
      const viewer = await authorize(call);
      return invoke(call.request, viewer, call);
    }, formatError);
  }

  return {
    ping: secured(() => ({})),
    listMatches: secured(async (request, viewer) => boundedPage(await handlers.matchFeed.list(request, viewer), serializePage)),
    streamMatch: streamMatch(authorize, handlers.matchFeed, serializePage),
    getMatchUnreadCount: secured((_request, viewer) => handlers.matchViews.count(viewer)),
    markMatchesViewed: secured(({ ids = [] }, viewer) => handlers.matchViews.mark(viewer, { ids })),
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
    listSessions: secured(() => handlers.listSessions()),
    listSessionErrors: secured(request => handlers.listSessionErrors(request)),
    previewSessionCleanup: secured(({ accountName = '' }) => handlers.cleanup.preview({ accountName })),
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
