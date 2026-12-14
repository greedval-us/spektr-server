// @ts-check
/** @import { RuleAdditions, RuleSource } from '../../rules/application/rule-index-manager.ts' */
/** @import { MatchRules, RuleMatch } from '../../rules/domain/rule.ts' */
/** @import { IncomingMessage } from '../domain/message.ts' */
import { logEvent } from '../../../shared/logger.ts';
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
  /** @type {{update: Promise<void>, settled: Promise<void>} | undefined} */
  let applying;

  return {
    /** @param {import('../../rules/domain/rule.ts').MatchInput} input */
    preview: input => index.active?.(input) ?? [],
    activeRevision: () => index.revision,
    hasRules: () => Boolean(applying) || index.ruleCount > 0,
    refreshRules: index.refresh,
    /** @param {RuleAdditions} [changes] */
    rulesChanged(changes) {
      const update = index.refresh(changes);
      if (applying?.update === update) return applying.settled;
      // The write already committed. Share its handled result with waiting deliveries
      // so a failed reload leaves the previous snapshot usable by every caller.
      const settled = update.catch(() => {
        logEvent('rules.refresh.failed');
      }).finally(() => {
        if (applying?.update === update) applying = undefined;
      });
      applying = { update, settled };
      return settled;
    },

    /** @param {IncomingMessage} message */
    async receive(message) {
      // Another commit may have started while we waited, including after a failure.
      while (applying) await applying.settled;
      const matchRules = index.active;
      if (!matchRules) return;
      const matches = capture ? capture.match(message, matchRules) : matchRules(message);
      if (!matches) return;
      if (matches.length || message.liveEdit || message.details?.discussion) await saveMessage(message, matches);
      processed?.(message, matches.length > 0);
    },
  };
}
