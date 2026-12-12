import { compileRules } from './rules/index.js';

export function createMessageCollector({ loadRules, readRevision, fallbackMatchRules, saveMessage, capture }) {
  let matchRules = fallbackMatchRules;
  let loadedRevision;

  return {
    hasRules: () => matchRules?.ruleCount > 0,
    async refreshRules() {
      // Read first: a commit concurrent with the load will be revisited on the next poll.
      const revision = await readRevision?.();
      if (readRevision && revision === loadedRevision) return;
      const stored = await loadRules();
      matchRules = stored === null ? fallbackMatchRules : compileRules(stored, { combineDuplicates: true });
      loadedRevision = revision;
    },

    async receive(message) {
      const matches = capture ? capture.match(message, matchRules) : matchRules(message);
      if (!matches) return;
      if (matches.length || message.details?.discussion) await saveMessage(message, matches);
    },
  };
}
