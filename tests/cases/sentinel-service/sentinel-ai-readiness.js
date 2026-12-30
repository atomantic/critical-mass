// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createSentinelService } = require('../../../src/sentinel/sentinel-service');
const { createProviderStore } = require('../../../src/ai/provider-store');

const makeSentinel = (providers) => createSentinelService(
  { to: () => ({ emit: () => {} }) },
  {
    readJSON: () => null,
    writeJSON: () => {},
    DATA_DIR: os.tmpdir(),
    providers,
    getSentinelConfig: () => ({
      enabled: true,
      pollIntervalMs: 60_000,
      feeds: [],
      keywords: { critical: [], warning: [], info: [] },
      aiClassification: { enabled: true, maxPerHour: 10 },
    }),
  },
);

describe('Sentinel proactive aiReadiness in getStatus', () => {
  it('reports not ready when no enabled API provider is configured', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-readiness-'));
    try {
      const providers = createProviderStore({ dataDir });
      const service = makeSentinel(providers);
      assert.deepEqual(service.getStatus().aiReadiness, {
        ready: false,
        providerName: null,
        defaultModel: null,
        reason: 'No enabled API provider is configured',
      });
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('reports not ready when the active provider has an invalid endpoint', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-readiness-'));
    try {
      fs.writeFileSync(path.join(dataDir, 'providers.json'), JSON.stringify({
        activeProvider: 'bad',
        providers: {
          bad: { id: 'bad', name: 'Broken', type: 'api', endpoint: 'file:///bad', enabled: true, defaultModel: 'm1' },
        },
      }));
      const providers = createProviderStore({ dataDir });
      const service = makeSentinel(providers);
      const { aiReadiness } = service.getStatus();
      assert.equal(aiReadiness.ready, false);
      assert.equal(aiReadiness.providerName, null);
      assert.equal(aiReadiness.defaultModel, null);
      assert.match(aiReadiness.reason || '', /must use http or https/);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('reports not ready when the active provider has no defaultModel', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-readiness-'));
    try {
      const providers = createProviderStore({ dataDir });
      providers.create({
        id: 'openai',
        name: 'OpenAI',
        type: 'api',
        endpoint: 'https://api.openai.com/v1',
        apiKey: 'sk-test',
        defaultModel: '',
        enabled: true,
      });
      const service = makeSentinel(providers);
      assert.deepEqual(service.getStatus().aiReadiness, {
        ready: false,
        providerName: 'OpenAI',
        defaultModel: null,
        reason: 'The active AI provider has no Default Model; choose one in AI Providers',
      });
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('reports ready with providerName and defaultModel when configured', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-readiness-'));
    try {
      const providers = createProviderStore({ dataDir });
      providers.create({
        id: 'openai',
        name: 'OpenAI',
        type: 'api',
        endpoint: 'https://api.openai.com/v1',
        apiKey: 'sk-test',
        models: ['gpt-4o', 'gpt-4o-mini'],
        defaultModel: 'gpt-4o-mini',
        enabled: true,
      });
      const service = makeSentinel(providers);
      assert.deepEqual(service.getStatus().aiReadiness, {
        ready: true,
        providerName: 'OpenAI',
        defaultModel: 'gpt-4o-mini',
        reason: null,
      });
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
