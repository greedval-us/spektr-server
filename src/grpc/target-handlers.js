import { failure } from '../errors.js';
import { positiveId } from '../request-validation.js';

function queueSelection(request) {
  if (request.selection === 'membership') throw failure('FAILED_PRECONDITION');
  if (request.selection !== 'id') throw failure('INVALID_ARGUMENT');
  const { id, expectedAccountName, expectedChatId } = request;
  const selection = { id };
  if (expectedAccountName !== undefined) selection.expectedAccountName = expectedAccountName;
  if (expectedChatId !== undefined) selection.expectedChatId = expectedChatId;
  return selection;
}

export function targetHandlers(handlers, secured) {
  const { targets } = handlers;
  return {
    listTargets: secured(request => targets.list(request)),
    listSessionTargets: secured(request => targets.listSession(request)),
    listSessionMemberships: secured(request => handlers.listSessionMemberships(request)),
    getSessionMembership: secured(request => handlers.getSessionMembership(request)),
    addTarget: secured(request => targets.add(request)),
    addTargets: secured((request, _viewer, call) => targets.addBatch(request, () => call.cancelled)),
    retryTarget: secured(request => targets.retry(request)),
    deleteTarget: secured(request => targets.remove(queueSelection(request))),
    leaveMembershipChecked: secured(request => {
      positiveId(request.expectedUserId);
      return targets.remove(request);
    }),
  };
}
