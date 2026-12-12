import { failure } from '../../../errors.js';
import { isOperationError, type Session } from '../domain/target.ts';
import type { DepartureAccount } from '../ports/accounts.ts';
import type { SharedChat, SharedChatStore } from '../ports/maintenance.ts';

type AccountLookup = (name: string) => DepartureAccount;

function checkedAccounts(targetAccount: AccountLookup, store: SharedChatStore) {
  function current(member: Session) {
    const session = targetAccount(member.accountName);
    if (session.userId !== member.userId) throw failure('ABORTED');
    return session;
  }

  async function run<T>(member: Session, action: (account: DepartureAccount) => Promise<T>): Promise<T> {
    try {
      return await action(current(member));
    } catch (error) {
      if (isOperationError(error) && error.code === 'RESOURCE_EXHAUSTED' && error.retryable !== false) {
        await store.noteLimit(member, error);
      }
      throw error;
    }
  }

  return { current, run };
}

export async function resolveSharedChat({ chatId, pair }: SharedChat, store: SharedChatStore, targetAccount: AccountLookup) {
  const accounts = checkedAccounts(targetAccount, store);

  async function verifyKeeper(keeper: Session, extra: Session) {
    const groups = await accounts.run(keeper, session => session.listMemberships());
    // Either session may have been replaced during the Telegram request.
    accounts.current(keeper);
    accounts.current(extra);
    return groups.some(group => group.chatId === chatId);
  }

  async function leave(keeper: Session, extra: Session) {
    let verificationError: unknown;
    const result = await accounts.run(extra, session => session.leaveGroup(chatId, async () => {
      try {
        if (await verifyKeeper(keeper, extra)) {
          await store.transfer(extra, keeper);
          return true;
        }
        // Only the outgoing session was confirmed in the chat. Keep it instead.
        await store.transfer(keeper, extra);
        await store.forget(keeper);
        return false;
      } catch (error) {
        // Do not attribute the keeper's rate limit to the outgoing account.
        verificationError = error;
        return false;
      }
    }));
    if (verificationError) throw verificationError;
    return result;
  }

  let [keeper, extra] = pair;
  let result = await leave(keeper, extra);
  if (result === 'owner') {
    [keeper, extra] = [extra, keeper];
    result = await leave(keeper, extra);
  }
  if (result === 'absent' && await verifyKeeper(keeper, extra)) await store.transfer(extra, keeper);
  if (result === 'left' || result === 'absent') await store.forget(extra);
}
