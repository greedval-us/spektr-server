import { compileRules } from './rules/index.js';

export function createMessageCollector({ loadRules, readRevision, fallbackMatchRules, saveMessage, capture }) {
  let matchRules = fallbackMatchRules;
  let loadedRevision;
  let tail = Promise.resolve();
  let queued;
  let applying;

  async function reload() {
    queued = undefined;
    // Read first so a commit concurrent with the load is picked up by the next refresh.
    const revision = await readRevision?.();
    if (readRevision && revision === loadedRevision) return;
    const stored = await loadRules();
    matchRules = stored === null ? fallbackMatchRules : compileRules(stored, { combineDuplicates: true });
    loadedRevision = revision;
  }

  function refreshRules() {
    // A write can share a queued read, never a poll which has already taken its snapshot.
    if (!queued) {
      queued = tail.then(reload, reload);
      tail = queued;
    }
    return queued;
  }

  return {
    hasRules: () => Boolean(applying) || matchRules?.ruleCount > 0,
    refreshRules,
    async rulesChanged() {
      const update = refreshRules();
      applying = update;
      try {
        await update;
      } catch {
        // The database already committed. A failed refresh must not invite a duplicate write.
        console.warn('Каталог сохранён, но правила не удалось обновить. Повторим попытку при следующей проверке.');
      } finally {
        if (applying === update) applying = undefined;
      }
    },

    async receive(message) {
      if (applying) await applying;
      const matches = capture ? capture.match(message, matchRules) : matchRules(message);
      if (!matches) return;
      if (matches.length || message.details?.discussion) await saveMessage(message, matches);
    },
  };
}
