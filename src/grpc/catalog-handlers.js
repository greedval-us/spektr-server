import { catalogEndpoint } from './catalog-pages.js';

export function catalogHandlers({ ruleCatalog, capture }, secured, authorize, service) {
  const rules = catalogEndpoint(authorize, request => ruleCatalog.listRules(request),
    service.ListRules.responseSerialize);
  const scenarios = catalogEndpoint(authorize, () => capture.list(),
    service.ListCaptureScenarios.responseSerialize);
  return {
    listRules: secured(rules.list),
    streamRules: rules.stream,
    saveRule: secured(request => ruleCatalog.saveRule(request)),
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
