import { targetListStatus as targetStatus } from '../../../contracts/targets.js';
import { failure } from '../../../errors.js';
import { requireAccountName } from '../../../request-validation.js';
import { target } from '../domain/presentation.ts';
import type { Page, Scope, TargetQueries } from '../ports/repository.ts';

export function createTargetQueries(repository: TargetQueries) {
  async function listPage(request: Page, scope?: Scope) {
    const { rows, nextBeforeId } = await repository.page(request, scope);
    return { targets: rows.map(target), nextBeforeId,
      ...(request.search || request.status ? { filtersApplied: true } : {}) };
  }

  return {
    async list(request: Page = {}) {
      const { search = '', status = '' } = request;
      if (typeof search !== 'string' || search.length > 256 || search.includes('\0') ||
          typeof status !== 'string' || (status && !Object.values(targetStatus).some(value => value === status && value !== targetStatus.removed))) {
        throw failure('INVALID_ARGUMENT');
      }
      return listPage({ ...request, search: search.trim(), status });
    },
    async listSession({ accountName, category, ...page }: Page & Partial<Scope> = {}) {
      requireAccountName(accountName);
      if (!accountName || (category !== 'joined' && category !== 'waiting')) throw failure('INVALID_ARGUMENT');
      return listPage(page, { accountName, category });
    },
  };
}
