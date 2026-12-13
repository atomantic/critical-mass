// @ts-check
const fs = require('node:fs');
const path = require('node:path');
const { mock } = require('node:test');
const { createProviderStore } = require('../../src/ai/provider-store');
const { loadWithFakes } = require('./module-fakes');

const DATA_DIR = '/synthetic-data';
const PROVIDERS_PATH = path.join(DATA_DIR, 'providers.json');
const keywords = { critical: ['halt'], warning: [], info: [] };
const successfulResponse = () => ({
  ok: true,
  json: async () => ({ choices: [{ message: { content: '{"severity":"critical","category":"market_event"}' } }] }),
});

// Load the actual classifier with isolated clock, provider-file and transport
// dependencies. No live provider config, credentials, DNS or network is accessed.
// Callers add `afterEach(() => mock.reset())` to undo the readFile and Date fakes (restoreAll leaves Date faked).
const loadClassifier = (options = {}) => {
  let dispatches = 0;
  let providers = { test: { enabled: true, type: 'api', endpoint: 'https://provider.example', defaultModel: 'test' } };
  // The store reads providers.json through fs.promises; serve the synthetic path
  // and pass every other path through.
  const readFile = fs.promises.readFile;
  mock.method(fs.promises, 'readFile', async (file, ...args) => {
    if (file !== PROVIDERS_PATH) return readFile.call(fs.promises, file, ...args);
    await options.beforeRead?.();
    return options.providersContent ?? JSON.stringify({ providers, activeProvider: options.activeProvider });
  });
  // Fake only Date, so the timeout paths keep running on the real timers.
  mock.timers.reset();
  mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const providersStore = createProviderStore({
    dataDir: DATA_DIR,
    fetchImpl: async (url, request) => {
      dispatches++;
      return options.fetch ? options.fetch(url, request) : successfulResponse();
    },
  });
  const module = loadWithFakes('sentinel/classifier', {
    logger: () => ({ createContextLogger: () => ({ warn: options.warn ?? (() => {}) }) }),
    'config/config-utils': (actual) => ({ ...actual, SENTINEL_DEFAULTS: { keywords } }),
  });
  return {
    classifier: {
      ...module,
      classifyByAI: (item, config, signal, status) => module.classifyByAI(providersStore, item, config, signal, status),
    },
    dispatchCount: () => dispatches,
    advance: (ms) => { mock.timers.tick(ms); },
    setProviders: (value) => { providers = value; },
  };
};

module.exports = { loadClassifier, keywords, successfulResponse };
