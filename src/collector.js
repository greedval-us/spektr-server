import { compileRules } from './rules/index.js';

export function createMessageCollector({ loadRules, fallbackMatchRules, saveMessage }) {
  let matchRules = fallbackMatchRules;

  return {
    hasRules: () => matchRules?.ruleCount > 0,
    async refreshRules() {
      const stored = await loadRules();
      matchRules = stored === null ? fallbackMatchRules : compileRules(stored, { combineDuplicates: true });
    },

    async receive(message) {
      const matches = matchRules(message);
      if (matches.length || message.details?.discussion) await saveMessage(message, matches);
    },
  };
}
