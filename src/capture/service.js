import { captureLimits } from '../config/telegram.js';
import { listCaptureScenarios, removeScenario, saveScenario } from '../db/capture-scenarios.js';
import { assignCapture, selectedMemberships } from '../db/chat-capture.js';
import { failure } from '../errors.js';
import { positiveId, requireAccountName, requireChatId } from '../request-validation.js';
import { isPositiveId, isRulePriority } from '../validation.js';
import { createCaptureCache } from './cache.js';

function selection({ accountName, userId, chatIds }) {
  requireAccountName(accountName);
  positiveId(userId);
  if (!Array.isArray(chatIds) || !chatIds.length || chatIds.length > captureLimits.maxChats ||
      new Set(chatIds).size !== chatIds.length) throw failure('INVALID_ARGUMENT');
  for (const chatId of chatIds) requireChatId(chatId);
  return { accountName, userId, chatIds };
}

function expectedStates(chatIds, expected = []) {
  if (!Array.isArray(expected)) throw failure('INVALID_ARGUMENT');
  if (!expected.length) return;
  if (expected.length !== chatIds.length) throw failure('INVALID_ARGUMENT');
  const states = new Map();
  for (const [index, chatId] of chatIds.entries()) {
    const state = expected[index];
    if (state?.chatId !== chatId || typeof state.paused !== 'boolean' ||
        (state.scenarioId !== '' && !isPositiveId(state.scenarioId))) throw failure('INVALID_ARGUMENT');
    states.set(chatId, state);
  }
  return states;
}

function requireRevision(id, version) {
  positiveId(id);
  if (version === '' || version === undefined) throw failure('FAILED_PRECONDITION');
  positiveId(version);
}

export function createCaptureService(pool) {
  const cache = createCaptureCache(pool);
  return {
    refresh: () => cache.refresh(),
    refreshAccount: account => cache.refresh([account]),
    canRead: cache.canRead,
    match: cache.match,
    list: () => listCaptureScenarios(pool),
    async get(input) {
      return selectedMemberships(pool, selection(input));
    },
    async save({ id = '', version = '', name, collectionId, minPriority }) {
      if (id !== '') requireRevision(id, version);
      else if (version !== '') throw failure('INVALID_ARGUMENT');
      if (!isPositiveId(collectionId) || !isRulePriority(minPriority) ||
          typeof name !== 'string' || !name.trim() || !name.isWellFormed() || name.includes('\0') ||
          name.length > captureLimits.scenarioName) throw failure('INVALID_ARGUMENT');
      return cache.change(saveScenario, { id, version, name: name.trim().normalize('NFC'), collectionId, minPriority });
    },
    async remove({ id, version }) {
      requireRevision(id, version);
      return cache.change(removeScenario, { id, version });
    },
    async assign(input) {
      const selected = selection(input);
      const { paused, scenarioId, expectedScenarioVersion = '' } = input;
      if ((paused === undefined && scenarioId === undefined) ||
          (paused !== undefined && typeof paused !== 'boolean') ||
          (scenarioId !== undefined && scenarioId !== '' && !isPositiveId(scenarioId))) throw failure('INVALID_ARGUMENT');
      if (scenarioId) requireRevision(scenarioId, expectedScenarioVersion);
      else if (expectedScenarioVersion !== '') throw failure('INVALID_ARGUMENT');
      const expected = expectedStates(selected.chatIds, input.expected);
      return cache.change(assignCapture, { ...selected, paused, scenarioId, expectedScenarioVersion, expected });
    },
  };
}
