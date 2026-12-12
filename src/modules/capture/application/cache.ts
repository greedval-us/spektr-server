import type { CaptureRepository, CaptureTransaction, Mutation, PolicyReader } from '../ports/repository.ts';
import { createCapturePolicy, type CaptureMessage, type MatchRules } from '../domain/policy.ts';

type Entry = { account: string; revision: string | undefined; policy: ReturnType<typeof createCapturePolicy> };
type PolicyStore = PolicyReader & Pick<CaptureRepository, 'transaction'>;

export function createCaptureCache(store: PolicyStore) {
  const accounts = new Map<string, Entry>();
  const defaults = createCapturePolicy([]);
  const policy = (account: string) => accounts.get(account)?.policy ?? defaults;
  let tail: Promise<unknown> = Promise.resolve();

  // An older poll must never overwrite a newer committed edit.
  function serialize<T>(operation: () => Promise<T>) {
    const work = tail.then(operation);
    tail = work.catch(() => {});
    return work;
  }

  async function changes(reader: PolicyReader, scope?: string[]): Promise<Entry[]> {
    if (scope?.length === 0) return [];
    const revisions = await reader.revisions(scope);
    const keys = scope ?? new Set([...revisions.keys(), ...accounts.keys()]);
    const changed = Array.from(keys).filter(name => accounts.get(name)?.revision !== revisions.get(name));
    if (!changed.length) return [];
    const rows = await reader.policies(changed);
    return changed.map(account => ({
      account, revision: revisions.get(account), policy: createCapturePolicy(rows.get(account) ?? []),
    }));
  }

  function publish(updates: Entry[]) {
    for (const entry of updates) {
      if (entry.revision === undefined) accounts.delete(entry.account);
      else accounts.set(entry.account, entry);
    }
  }

  return {
    refresh: (scope?: string[]) => serialize(async () => publish(await changes(store, scope))),
    change: <T>(operation: (writer: CaptureTransaction) => Promise<Mutation<T>>) => serialize(async () => {
      const { result, updates } = await store.transaction(async writer => {
        const mutation = await operation(writer);
        return { result: mutation.result, updates: await changes(writer, mutation.accounts) };
      });
      publish(updates);
      return result;
    }),
    canRead: (account: string, userId: string, chatId: string) => policy(account).canRead(account, userId, chatId),
    match: <M extends CaptureMessage, Match>(message: M, matchRules: MatchRules<M, Match>) =>
      policy(message.account).match(message, matchRules),
  };
}
