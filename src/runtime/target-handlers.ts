import type { createTargetService } from '../modules/targets/index.ts';
import type { Target } from '../modules/targets/domain/target.ts';

type TargetOperations = Pick<ReturnType<typeof createTargetService>,
  'list' | 'listSession' | 'add' | 'addBatch' | 'retry' | 'remove'>;

// Keep worker scheduling outside the repository and the gRPC adapter.
export function createTargetHandlers(targets: TargetOperations, wake: () => void,
  present: (row: Target) => Target = row => row): TargetOperations {
  function withStatus(page: Awaited<ReturnType<TargetOperations['list']>>) {
    return { ...page, targets: page.targets.map(present) };
  }
  function afterWrite<Request, Reply>(operation: (request: Request) => Promise<Reply>) {
    return async (request: Request) => {
      const result = await operation(request);
      wake();
      return result;
    };
  }

  return {
    list: request => targets.list(request).then(withStatus),
    listSession: request => targets.listSession(request).then(withStatus),
    add: afterWrite(targets.add),
    retry: afterWrite(targets.retry),
    remove: afterWrite(targets.remove),
    async addBatch(request, cancelled) {
      // Even an interrupted import can have committed a prefix.
      try { return await targets.addBatch(request, cancelled); }
      finally { wake(); }
    },
  };
}
