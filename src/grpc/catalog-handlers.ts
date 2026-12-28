import type grpc from '@grpc/grpc-js';
import type { TelegramSessionsDefinition } from '../../.cache/grpc/spektr/v1/TelegramSessions.js';
import type { SaveRuleRequest__Output } from '../../.cache/grpc/spektr/v1/SaveRuleRequest.js';
import type { RulePageRequest__Output } from '../../.cache/grpc/spektr/v1/RulePageRequest.js';
import type { CaptureCatalog } from '../../.cache/grpc/spektr/v1/CaptureCatalog.js';
import type { CaptureCatalogRequest__Output } from '../../.cache/grpc/spektr/v1/CaptureCatalogRequest.js';
import type { Handlers, Secured, ServiceHandlers } from './session-handlers.ts';
import type { Authorize } from './rpc.ts';
import { rpcMetadata } from '../contracts/transport.js';
import { failure } from '../errors.js';
import { positiveId } from '../request-validation.js';
import { catalogEndpoint } from './catalog-pages.js';

function editIdentity(metadata: grpc.Metadata, key: string) {
  const values = metadata.get(key);
  if (values.length !== 1) throw failure('INVALID_ARGUMENT');
  return positiveId(values[0]);
}

function replacement(request: SaveRuleRequest__Output, metadata: grpc.Metadata) {
  if (request.id || request.version) throw failure('INVALID_ARGUMENT');
  return { ...request,
    id: editIdentity(metadata, rpcMetadata.ruleId),
    version: editIdentity(metadata, rpcMetadata.ruleVersion),
  };
}

type CatalogHandlers = Pick<ServiceHandlers, 'listPriorities' | 'listRules' | 'streamRules' | 'saveRule' | 'replaceRule' |
  'importRules' | 'deleteRule' | 'saveCollection' | 'deleteCollection' | 'listCaptureScenarios' |
  'streamCaptureScenarios' | 'saveCaptureScenario' | 'deleteCaptureScenario' | 'getChatCapture' | 'setChatCapture' | 'listMonitoring' | 'listDeferredReplies' | 'controlSource'>;

export function catalogHandlers({ ruleCatalog, capture, monitoring }: Handlers, secured: Secured,
  authorize: Authorize, service: TelegramSessionsDefinition): CatalogHandlers {
  const rules = catalogEndpoint(authorize, (request: RulePageRequest__Output) => ruleCatalog.listRules(request),
    service.ListRules.responseSerialize, ruleCatalog?.streamRules);
  const scenarios = catalogEndpoint<CaptureCatalogRequest__Output, CaptureCatalog>(authorize, request => capture.list(request),
    service.ListCaptureScenarios.responseSerialize, capture?.stream && ((_request, send) => capture.stream(send)));
  return {
    listPriorities: secured(({ offset = 0 }) => ruleCatalog.listPriorities(offset)),
    listRules: secured(rules.list),
    streamRules: rules.stream,
    saveRule: secured(request => ruleCatalog.saveRule(request)),
    replaceRule: secured((request, _viewer, call) => ruleCatalog.saveRule(replacement(request, call.metadata))),
    importRules: secured(request => ruleCatalog.importRules(request)),
    deleteRule: secured(request => ruleCatalog.deleteRule(request)),
    saveCollection: secured(request => ruleCatalog.saveCollection(request)),
    deleteCollection: secured(request => ruleCatalog.deleteCollection(request)),
    listCaptureScenarios: secured(scenarios.list),
    streamCaptureScenarios: scenarios.stream,
    saveCaptureScenario: secured(({ name = '', collectionId = '', minPriority, ...revision }) => {
      if (minPriority === undefined) throw failure('INVALID_ARGUMENT');
      return capture.save({ ...revision, name, collectionId, minPriority });
    }),
    deleteCaptureScenario: secured(({ id = '', version = '' }) => capture.remove({ id, version })),
    listMonitoring: secured(({ search = '', offset = 0, unavailableFilter }) => monitoring.list(search, offset, unavailableFilter)),
    listDeferredReplies: secured(({ accountName = '', userId = '', chatId = '', afterId = 0 }) =>
      monitoring.deferred({ accountName, userId, chatId }, afterId)),
    controlSource: secured(({ accountName = '', userId = '', chatId = '', action = '', revision = '' }) =>
      monitoring.control({ accountName, userId, chatId, action, revision })),
    getChatCapture: secured(({ accountName = '', userId = '', chatIds = [] }) =>
      capture.get({ accountName, userId, chatIds })),
    setChatCapture: secured(({ accountName = '', userId = '', chatIds = [], expected, ...request }) => {
      const states = expected?.map(({ chatId, paused, scenarioId }) => {
        if (chatId === undefined || paused === undefined || scenarioId === undefined) throw failure('INVALID_ARGUMENT');
        return { chatId, paused, scenarioId };
      });
      return capture.assign({ ...request, accountName, userId, chatIds, ...(states && { expected: states }) });
    }),
  };
}
