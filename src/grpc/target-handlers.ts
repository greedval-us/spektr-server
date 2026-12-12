import type { DeleteTargetRequest__Output } from '../../.cache/grpc/spektr/v1/DeleteTargetRequest.js';
import type { Handlers, Secured, ServiceHandlers } from './session-handlers.ts';
import { failure } from '../errors.js';
import { positiveId } from '../request-validation.js';

function queueSelection(request: DeleteTargetRequest__Output) {
  if (request.selection === 'membership') throw failure('FAILED_PRECONDITION');
  if (request.selection !== 'id') throw failure('INVALID_ARGUMENT');
  const { id, expectedAccountName, expectedChatId } = request;
  return { id: positiveId(id),
    ...(expectedAccountName !== undefined && { expectedAccountName }),
    ...(expectedChatId !== undefined && { expectedChatId }),
  };
}

type TargetHandlers = Pick<ServiceHandlers, 'listTargets' | 'listSessionTargets' | 'listSessionMemberships' |
  'getSessionMembership' | 'addTarget' | 'addTargets' | 'retryTarget' | 'deleteTarget' | 'leaveMembershipChecked'>;

export function targetHandlers(handlers: Handlers, secured: Secured): TargetHandlers {
  const { targets } = handlers;
  return {
    listTargets: secured(request => targets.list(request)),
    listSessionTargets: secured(({ category, ...request }) => {
      if (category !== 'joined' && category !== 'waiting') throw failure('INVALID_ARGUMENT');
      return targets.listSession({ ...request, category });
    }),
    listSessionMemberships: secured(({ accountName = '', ...request }) => handlers.listSessionMemberships({ ...request, accountName })),
    getSessionMembership: secured(({ accountName = '', chatId = '' }) => handlers.getSessionMembership({ accountName, chatId })),
    addTarget: secured(({ reference = '', ...request }) => targets.add({ ...request, reference })),
    addTargets: secured(({ references = [], ...request }, _viewer, call) =>
      targets.addBatch({ ...request, references }, () => call.cancelled)),
    retryTarget: secured(request => targets.retry(request)),
    deleteTarget: secured(request => targets.remove(queueSelection(request))),
    leaveMembershipChecked: secured(request => {
      positiveId(request.expectedUserId);
      return targets.remove(request);
    }),
  };
}
