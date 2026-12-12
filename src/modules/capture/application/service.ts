import { captureLimits } from '../../../config/telegram.js';
import type { Assignment, ChatState, Revision, ScenarioFields, Selection } from '../domain/capture.ts';
import type { CaptureRepository, CatalogQuery, SendCatalog } from '../ports/repository.ts';
import { failure } from '../../../errors.js';
import { positiveId, requireAccountName, requireChatId } from '../../../request-validation.js';
import { isPositiveId, isRulePriority } from '../../../validation.js';
import { createCaptureCache } from './cache.ts';

function selection({ accountName, userId, chatIds }: Selection): Selection {
  requireAccountName(accountName);
  positiveId(userId);
  if (!Array.isArray(chatIds) || !chatIds.length || chatIds.length > captureLimits.maxChats ||
      new Set(chatIds).size !== chatIds.length) throw failure('INVALID_ARGUMENT');
  for (const chatId of chatIds) requireChatId(chatId);
  return { accountName, userId, chatIds };
}

function expectedStates(chatIds: string[], expected: ChatState[] = []) {
  if (!Array.isArray(expected)) throw failure('INVALID_ARGUMENT');
  if (!expected.length) return;
  if (expected.length !== chatIds.length) throw failure('INVALID_ARGUMENT');
  const states = new Map<string, ChatState>();
  for (const [index, chatId] of chatIds.entries()) {
    const state = expected[index];
    if (!state || state.chatId !== chatId || typeof state.paused !== 'boolean' ||
        (state.scenarioId !== '' && !isPositiveId(state.scenarioId))) throw failure('INVALID_ARGUMENT');
    states.set(chatId, state);
  }
  return states;
}

function requireRevision(id: string, version: string) {
  positiveId(id);
  if (version === '' || version === undefined) throw failure('FAILED_PRECONDITION');
  positiveId(version);
}

export function createCaptureApplication(store: CaptureRepository) {
  const cache = createCaptureCache(store);
  return {
    refresh: () => cache.refresh(),
    refreshAccount: (account: string) => cache.refresh([account]),
    canRead: cache.canRead,
    match: cache.match,
    list: (request?: CatalogQuery) => store.list(request),
    stream: (send: SendCatalog) => store.stream(send),
    async get(input: Selection) {
      return store.selected(selection(input));
    },
    async save({ id = '', version = '', name, collectionId, minPriority }: ScenarioFields & Partial<Revision>) {
      if (id !== '') requireRevision(id, version);
      else if (version !== '') throw failure('INVALID_ARGUMENT');
      if (!isPositiveId(collectionId) || !isRulePriority(minPriority) ||
          typeof name !== 'string' || !name.trim() || !name.isWellFormed() || name.includes('\0') ||
          name.length > captureLimits.scenarioName) throw failure('INVALID_ARGUMENT');
      const data = { id, version, name: name.trim().normalize('NFC'), collectionId, minPriority };
      return cache.change(writer => writer.save(data));
    },
    async remove({ id, version }: Revision) {
      requireRevision(id, version);
      return cache.change(writer => writer.remove({ id, version }));
    },
    async assign(input: Assignment) {
      const selected = selection(input);
      const { paused, scenarioId, expectedScenarioVersion = '' } = input;
      if ((paused === undefined && scenarioId === undefined) ||
          (paused !== undefined && typeof paused !== 'boolean') ||
          (scenarioId !== undefined && scenarioId !== '' && !isPositiveId(scenarioId))) throw failure('INVALID_ARGUMENT');
      if (scenarioId) requireRevision(scenarioId, expectedScenarioVersion);
      else if (expectedScenarioVersion !== '') throw failure('INVALID_ARGUMENT');
      const expected = expectedStates(selected.chatIds, input.expected);
      return cache.change(writer => writer.assign({ ...selected, paused, scenarioId, expectedScenarioVersion, expected }));
    },
  };
}
