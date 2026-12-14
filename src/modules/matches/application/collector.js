// @ts-check
/** @import { RuleSource } from '../../rules/application/rule-index-manager.ts' */
/** @import { MatchRules, RuleMatch } from '../../rules/domain/rule.ts' */
/** @import { IncomingMessage } from '../domain/message.ts' */
import { logEvent } from '../../../shared/logger.ts';
import { RuleActivation } from '../../rules/application/rule-activation.ts';
import { RuleIndexManager } from '../../rules/application/rule-index-manager.ts';

/**
 * @param {RuleSource & {
 *   saveMessage(message: IncomingMessage, matches: RuleMatch[]): Promise<void>,
 *   processed?(message: IncomingMessage, matched: boolean): void,
 *   capture?: {match(message: IncomingMessage, matchRules: MatchRules): RuleMatch[] | null}
 * }} options
 */
export function createMessageCollector({ saveMessage, capture, processed, ...source }) {
  const index = new RuleIndexManager(source);
  const activation = new RuleActivation(index, () => logEvent('rules.refresh.failed'));

  return {
    /** @param {import('../../rules/domain/rule.ts').MatchInput} input */
    preview: input => index.active?.(input) ?? [],
    activeRevision: () => index.revision,
    hasRules: () => activation.pending || index.ruleCount > 0,
    refreshRules: activation.refresh,
    rulesChanged: activation.committed,

    /** @param {IncomingMessage} message */
    async receive(message) {
      // Another commit may have started while we waited, including after a failure.
      while (activation.pending) await activation.wait();
      const matchRules = index.active;
      if (!matchRules) return;
      const matches = capture ? capture.match(message, matchRules) : matchRules(message);
      if (!matches) return;
      if (matches.length || message.liveEdit || message.details?.discussion) await saveMessage(message, matches);
      processed?.(message, matches.length > 0);
    },
  };
}
