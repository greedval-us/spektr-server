// @ts-check
/** @import { RuleAdditions, RuleSource } from '../../rules/application/rule-index-manager.ts' */
/** @import { MatchRules, RuleMatch } from '../../rules/domain/rule.ts' */
/** @import { IncomingMessage } from '../domain/message.ts' */
import { logEvent } from '../../../shared/logger.ts';
import { RuleIndexManager } from '../../rules/application/rule-index-manager.ts';

/**
 * @param {RuleSource & {
 *   saveMessage(message: IncomingMessage, matches: RuleMatch[]): Promise<void>,
 *   capture?: {match(message: IncomingMessage, matchRules: MatchRules): RuleMatch[] | null}
 * }} options
 */
export function createMessageCollector({ saveMessage, capture, ...source }) {
  const index = new RuleIndexManager(source);
  /** @type {Promise<void> | undefined} */
  let applying;

  return {
    hasRules: () => Boolean(applying) || index.ruleCount > 0,
    refreshRules: index.refresh,
    /** @param {RuleAdditions} [changes] */
    async rulesChanged(changes) {
      const update = index.refresh(changes);
      applying = update;
      try {
        await update;
      } catch {
        // The database already committed. A failed refresh must not invite a duplicate write.
        logEvent('rules.refresh.failed');
      } finally {
        if (applying === update) applying = undefined;
      }
    },

    /** @param {IncomingMessage} message */
    async receive(message) {
      while (applying) await applying;
      const matchRules = index.active;
      if (!matchRules) return;
      const matches = capture ? capture.match(message, matchRules) : matchRules(message);
      if (!matches) return;
      if (matches.length || message.details?.discussion) await saveMessage(message, matches);
    },
  };
}
