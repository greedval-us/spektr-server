import { failure } from '../../../errors.js';
import { requireAccountName } from '../../../request-validation.js';
import { target } from '../domain/presentation.ts';
import type { Page, Scope, TargetQueries } from '../ports/repository.ts';

export function createTargetQueries(repository: TargetQueries) {
  async function listPage(request: Page, scope?: Scope) {
    const { rows, nextBeforeId } = await repository.page(request, scope);
    return { targets: rows.map(target), nextBeforeId };
  }

  return {
    list: (request: Page = {}) => listPage(request),
    async listSession({ accountName, category, ...page }: Page & Partial<Scope> = {}) {
      requireAccountName(accountName);
      if (!accountName || (category !== 'joined' && category !== 'waiting')) throw failure('INVALID_ARGUMENT');
      return listPage(page, { accountName, category });
    },
  };
}
