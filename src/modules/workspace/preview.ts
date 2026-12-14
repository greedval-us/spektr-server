import type { Pool } from 'pg';
import type { RulePreview } from '../../../.cache/grpc/spektr/v1/RulePreview.js';
import type { MatchInput, RuleMatch } from '../rules/domain/rule.ts';
import { positiveId } from '../../request-validation.js';
import { failure } from '../../errors.js';

export class RuleTester {
  #pool: Pool;
  #match: (input: MatchInput) => RuleMatch[];

  constructor(pool: Pool, match: (input: MatchInput) => RuleMatch[]) {
    this.#pool = pool;
    this.#match = match;
  }

  async preview({ text = '', senderId = '', scenarioId = '' }: RulePreview) {
    if ((!text && !senderId) || text.length > 8192 || text.includes('\0')) throw failure('INVALID_ARGUMENT');
    if (senderId) positiveId(senderId);
    const matches = this.#match({ text, senderId: senderId || null });
    let selected = matches;
    if (scenarioId) {
      const { rows: [scenario] } = await this.#pool.query<{ collection_id: string; min_priority: number }>(
        'SELECT collection_id::text,min_priority FROM capture_scenarios WHERE id=$1', [positiveId(scenarioId)]);
      if (!scenario) throw failure('NOT_FOUND');
      selected = matches.filter(rule => rule.collectionId === scenario.collection_id && rule.priority >= scenario.min_priority);
    }
    return { total: selected.length, excluded: matches.length - selected.length,
      reasons: selected.slice(0, 50).map(rule => ({ kind: rule.kind, priority: rule.priority,
        value: rule.value.slice(0, 512), matchedText: rule.matchedText.slice(0, 512), collection: rule.collectionName ?? '' })) };
  }
}
