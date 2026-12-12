import { targetStatus, isCovered } from '../../../contracts/targets.js';
import { failure } from '../../../errors.js';
import { positiveId, requireAccountName, requireChatId } from '../../../request-validation.js';
import { parseTargetReference } from '../domain/reference.ts';
import { target } from '../domain/presentation.ts';
import type { Target } from '../domain/target.ts';
import type { MembershipDirectory } from '../ports/accounts.ts';
import type { Removal, TargetCommands } from '../ports/repository.ts';

type RemoveRequest = {
  id?: string; accountName?: string; chatId?: string; expectedUserId?: string;
  expectedAccountName?: string; expectedChatId?: string;
};

// Distinguish an omitted expectation from an explicitly unassigned queue entry.
export function removalSelection(request: RemoveRequest): Removal {
  const { id, accountName, chatId, expectedAccountName, expectedChatId, expectedUserId } = request;
  if (id) {
    if (accountName || chatId || expectedUserId !== undefined) throw failure('INVALID_ARGUMENT');
    const selection: Removal = { id: positiveId(id) };
    if (expectedAccountName !== undefined) {
      if (expectedAccountName !== '') requireAccountName(expectedAccountName);
      selection.expectedAccountName = expectedAccountName;
    }
    if (expectedChatId !== undefined) {
      if (expectedChatId !== '') requireChatId(expectedChatId);
      selection.expectedChatId = expectedChatId;
    }
    return selection;
  }
  if (expectedAccountName !== undefined || expectedChatId !== undefined || !accountName || !chatId) {
    throw failure('INVALID_ARGUMENT');
  }
  requireAccountName(accountName);
  requireChatId(chatId);
  return { accountName, chatId, expectedUserId: positiveId(expectedUserId) };
}

export function createTargetCommands(repository: TargetCommands, directory: MembershipDirectory) {
  async function add({ reference, refreshMemberships = false }: { reference: string; refreshMemberships?: boolean }): Promise<Target> {
    return repository.import(parseTargetReference(reference), async (store, row) => {
      const online = directory.online();
      const ready = directory.ready(online, refreshMemberships);
      if (isCovered(row.status) || row.status === targetStatus.left) {
        if (row.status !== targetStatus.left && !ready && online.some(session => session.accountName === row.account)) {
          await store.requestRecheck(row.id);
          return target(row);
        }
        row = await store.reopen(row);
      }
      if (!ready || row.status !== targetStatus.pending) return target(row);
      const sessionNames = await directory.savedAndOnline(online);
      const covered = await store.cover(row, { sessionNames });
      if (covered && await store.cancelRemovedAlias(covered, covered.chat_id)) throw failure('FAILED_PRECONDITION');
      return target(covered ?? row);
    });
  }

  return {
    add,
    async remove(input: RemoveRequest = {}) { return repository.remove(removalSelection(input)); },
    async retry({ id }: { id?: string } = {}) { return target(await repository.retry(positiveId(id))); },
  };
}
