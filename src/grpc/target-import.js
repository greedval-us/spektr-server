import { maxTargetBatchEntries } from '../config/telegram.js';
import { failure } from '../errors.js';
import { operationCodes } from '../targets/model.js';

// Each confirmed target retains AddTarget's transaction and alias reconciliation.
// Stop at the first operational failure so the client can retry the remaining suffix.
export async function addTargetBatch({ references, refreshMemberships = false }, add, cancelled) {
  if (!Array.isArray(references) || !references.length || references.length > maxTargetBatchEntries) {
    throw failure('INVALID_ARGUMENT');
  }
  const targetIds = [];
  for (const reference of references) {
    if (cancelled()) throw failure('CANCELLED');
    try {
      const target = await add({ reference, refreshMemberships });
      targetIds.push(target.id);
      refreshMemberships = false;
    } catch (error) {
      if (error.code !== 'INVALID_ARGUMENT') {
        return { targetIds, errorCode: operationCodes.has(error.code) ? error.code : 'INTERNAL' };
      }
      targetIds.push('');
    }
  }
  return { targetIds, errorCode: '' };
}
