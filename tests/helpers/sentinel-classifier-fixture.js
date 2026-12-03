// @ts-check
const fs = require('node:fs');
const { readFileSync } = fs;
const path = require('node:path');
const vm = require('node:vm');
const { createProviderStore } = require('../../src/ai/provider-store');
const feedPoller = require('../../src/sentinel/feed-poller');

const sourcePath = path.join(__dirname, '../../src/sentinel/classifier.js');
const source = readFileSync(sourcePath, 'utf8');
const keywords = { critical: ['halt'], warning: [], info: [] };
const successfulResponse = () => ({
  ok: true,
  json: async () => ({ choices: [{ message: { content: '{"severity":"critical","category":"market_event"}' } }] }),
});

// Load the actual classifier with isolated clock, provider-file and transport
// dependencies. No live provider config, credentials, DNS or network is accessed.
const loadClassifier = (options = {}) => {
  let now = 1_000_000;
  let dispatches = 0;
  let providers = { test: { enabled: true, type: 'api', endpoint: 'https://provider.example', defaultModel: 'test' } };
  const storeModule = { exports: {} };
  const storePath = require.resolve('../../src/ai/provider-store');
  vm.runInNewContext(readFileSync(storePath, 'utf8'), {
    module: storeModule,
    __dirname: path.dirname(storePath),
    JSON,
    AbortController, AbortSignal, setTimeout, clearTimeout,
    require: (name) => name === 'fs' ? {
      promises: {
        readFile: async () => {
          await options.beforeRead?.();
          return options.providersContent ?? JSON.stringify({ providers, activeProvider: options.activeProvider });
        },
      },
    } : require(require.resolve(name, { paths: [path.dirname(storePath)] })),
  }, { filename: storePath });
  const providersStore = /** @type {{ createProviderStore: typeof createProviderStore }} */ (storeModule.exports).createProviderStore({
    dataDir: '/synthetic-data',
    fetchImpl: async (url, request) => {
      dispatches++;
      return options.fetch ? options.fetch(url, request) : successfulResponse();
    },
  });
  const module = { exports: {} };
  vm.runInNewContext(source, {
    module,
    __dirname: path.dirname(sourcePath),
    Date: { now: () => now },
    URL,
    // Use the host JSON parser so its SyntaxError shares the diagnostics helper's realm.
    JSON,
    AbortController, AbortSignal, setTimeout, clearTimeout,
    require: (name) => {
      if (name === '../logger') return { createContextLogger: () => ({ warn: options.warn ?? (() => {}) }) };
      if (name === '../config-utils') return { SENTINEL_DEFAULTS: { keywords } };
      if (name === './feed-poller') return feedPoller;
      if (name === '../ai-security') return require('../../src/ai-security');
      throw new Error('Unexpected dependency: ' + name);
    },
  }, { filename: sourcePath });
  return {
    classifier: {
      ...module.exports,
      classifyByAI: (item, config, signal) => module.exports.classifyByAI(providersStore, item, config, signal),
    },
    dispatchCount: () => dispatches,
    advance: (ms) => { now += ms; },
    setProviders: (value) => { providers = value; },
  };
};

module.exports = { loadClassifier, keywords, successfulResponse };
