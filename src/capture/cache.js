import { captureRevisions, changeCapture, loadCapturePolicies } from '../db/capture-policies.js';
import { createCapturePolicy } from './policy.js';

export function createCaptureCache(pool) {
  const accounts = new Map();
  const defaults = createCapturePolicy([]);
  const policy = account => accounts.get(account)?.policy ?? defaults;
  let tail = Promise.resolve();

  // An older poll must never overwrite a newer committed edit.
  function serialize(operation) {
    const work = tail.then(operation);
    tail = work.catch(() => {});
    return work;
  }

  async function changes(db, scope) {
    if (scope?.length === 0) return [];
    const revisions = await captureRevisions(db, scope);
    const keys = scope ?? new Set([...revisions.keys(), ...accounts.keys()]);
    const changed = Array.from(keys).filter(name => accounts.get(name)?.revision !== revisions.get(name));
    if (!changed.length) return [];
    const rows = await loadCapturePolicies(db, changed);
    return changed.map(account => ({
      account, revision: revisions.get(account), policy: createCapturePolicy(rows.get(account) ?? []),
    }));
  }

  function publish(updates) {
    for (const entry of updates) {
      if (entry.revision === undefined) accounts.delete(entry.account);
      else accounts.set(entry.account, entry);
    }
  }

  return {
    refresh: scope => serialize(async () => publish(await changes(pool, scope))),
    change: (operation, input) => serialize(async () => {
      const { result, updates } = await changeCapture(pool, operation, input, changes);
      publish(updates);
      return result;
    }),
    canRead: (account, userId, chatId) => policy(account).canRead(account, userId, chatId),
    match: (message, matchRules) => policy(message.account).match(message, matchRules),
  };
}
