import type { createTargetService } from '../modules/targets/index.ts';

type TargetOperations = Pick<ReturnType<typeof createTargetService>,
  'list' | 'listSession' | 'add' | 'addBatch' | 'retry' | 'remove'>;

// Keep worker scheduling outside the repository and the gRPC adapter.
export function createTargetHandlers(targets: TargetOperations, wake: () => void): TargetOperations {
  function afterWrite<Request, Reply>(operation: (request: Request) => Promise<Reply>) {
    return async (request: Request) => {
      const result = await operation(request);
      wake();
      return result;
    };
  }

  return {
    list: targets.list,
    listSession: targets.listSession,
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
