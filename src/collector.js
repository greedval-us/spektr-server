import { createCatalogIndex } from './rules/index.js';

export function createMessageCollector({ loadRules, readRevision, fallbackMatchRules, saveMessage, capture }) {
  let index;
  let loadedRevision;
  let tail = Promise.resolve();
  let queued;
  let applying;

  async function reload() {
    const { changes } = queued;
    queued = undefined;
    const revision = await readRevision?.();
    if (readRevision && revision === loadedRevision) return;
    if (index && changes && loadedRevision === changes.baseRevision && changes.revision === revision) {
      if (changes.additions.length) index.append(changes.additions);
      loadedRevision = revision;
      return;
    }
    const stored = await loadRules();
    const next = stored === null ? undefined : createCatalogIndex(stored);
    // A concurrent commit may already be in the loaded rows. Only a stable
    // snapshot is a safe starting point for the next incremental update.
    loadedRevision = next && readRevision && await readRevision() !== revision ? undefined : revision;
    index = next;
  }

  function refreshRules(changes) {
    // A write can share a queued read, never a poll which has already taken its snapshot.
    if (!queued) {
      tail = tail.then(reload, reload);
      queued = { changes, work: tail };
    } else {
      // Coalesced writes may have committed in a different order.
      queued.changes = undefined;
    }
    return queued.work;
  }

  return {
    hasRules: () => Boolean(applying) || (index ?? fallbackMatchRules)?.ruleCount > 0,
    refreshRules,
    async rulesChanged(changes) {
      const update = refreshRules(changes);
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
      const matchRules = index?.match ?? fallbackMatchRules;
      const matches = capture ? capture.match(message, matchRules) : matchRules(message);
      if (!matches) return;
      if (matches.length || message.details?.discussion) await saveMessage(message, matches);
    },
  };
}
