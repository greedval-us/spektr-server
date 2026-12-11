import { captureLimits } from '../config/telegram.js';
import { assignCapture, changeCapture, listCaptureScenarios, loadCapturePolicies,
  removeScenario, saveScenario } from '../db/capture-scenarios.js';
import { failure, requireAccountName, requireChatId } from '../targets/model.js';
import { isPositiveId, isRulePriority } from '../validation.js';
import { createCapturePolicy } from './policy.js';

export function createCaptureService(pool) {
  let policy = createCapturePolicy([]);
  let tail = Promise.resolve();

  // Publish only committed policies, in order, without querying PostgreSQL per message.
  function serialize(operation) {
    const work = tail.then(operation);
    tail = work.catch(() => {});
    return work;
  }

  function change(operation, input) {
    return serialize(async () => {
      const { result, policies } = await changeCapture(pool, operation, input);
      policy = createCapturePolicy(policies);
      return result;
    });
  }

  return {
    refresh: () => serialize(async () => { policy = createCapturePolicy(await loadCapturePolicies(pool)); }),
    canRead: (...args) => policy.canRead(...args),
    match: (message, matchRules) => policy.match(message, matchRules),
    list: () => listCaptureScenarios(pool),
    async save({ id = '', name, collectionId, minPriority }) {
      if ((id !== '' && !isPositiveId(id)) || !isPositiveId(collectionId) || !isRulePriority(minPriority) ||
          typeof name !== 'string' || !name.trim() || !name.isWellFormed() || name.includes('\0') ||
          name.length > captureLimits.scenarioName) throw failure('INVALID_ARGUMENT');
      return change(saveScenario, { id, name: name.trim().normalize('NFC'), collectionId, minPriority });
    },
    async remove({ id }) {
      if (!isPositiveId(id)) throw failure('INVALID_ARGUMENT');
      return change(removeScenario, { id });
    },
    async assign({ accountName, userId, chatIds, paused, scenarioId }) {
      requireAccountName(accountName);
      if (!isPositiveId(userId) || (paused === undefined && scenarioId === undefined) ||
          (paused !== undefined && typeof paused !== 'boolean') ||
          (scenarioId !== undefined && scenarioId !== '' && !isPositiveId(scenarioId)) ||
          !Array.isArray(chatIds) || !chatIds.length || chatIds.length > captureLimits.maxChats ||
          new Set(chatIds).size !== chatIds.length) throw failure('INVALID_ARGUMENT');
      chatIds.forEach(requireChatId);
      return change(assignCapture, { accountName, userId, chatIds, paused, scenarioId });
    },
  };
}
