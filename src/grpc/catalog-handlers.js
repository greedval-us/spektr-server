import { rpcMetadata } from '../contracts/transport.js';
import { failure } from '../errors.js';
import { positiveId } from '../request-validation.js';
import { catalogEndpoint } from './catalog-pages.js';

function editIdentity(metadata, key) {
  const values = metadata.get(key);
  if (values.length !== 1) throw failure('INVALID_ARGUMENT');
  return positiveId(values[0]);
}

function replacement(request, metadata) {
  if (request.id || request.version) throw failure('INVALID_ARGUMENT');
  return { ...request,
    id: editIdentity(metadata, rpcMetadata.ruleId),
    version: editIdentity(metadata, rpcMetadata.ruleVersion),
  };
}

export function catalogHandlers({ ruleCatalog, capture }, secured, authorize, service) {
  const rules = catalogEndpoint(authorize, request => ruleCatalog.listRules(request),
    service.ListRules.responseSerialize, ruleCatalog?.streamRules);
  const scenarios = catalogEndpoint(authorize, request => capture.list(request),
    service.ListCaptureScenarios.responseSerialize, capture?.stream && ((_request, send) => capture.stream(send)));
  return {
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
    saveCaptureScenario: secured(request => capture.save(request)),
    deleteCaptureScenario: secured(request => capture.remove(request)),
    getChatCapture: secured(request => capture.get(request)),
    setChatCapture: secured(request => capture.assign(request)),
  };
}
