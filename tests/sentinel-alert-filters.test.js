// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const registerSentinelRoutes = require('../src/routes/sentinel-routes');
const { createSentinelService } = require('../src/sentinel/sentinel-service');

const makeAlerts = () => {
  const now = Date.now();
  return [
    {
      id: 'a1',
      severity: 'critical',
      title: 'Exchange halts BTC withdrawals after hot wallet exploit',
      summary: 'Operations paused pending security audit.',
      source: 'CoinDesk',
      category: 'exchange_incident',
      suggestedAction: 'Pause automated buys on affected venues',
      matchedKeywords: ['withdrawals', 'exploit'],
      detectedAt: new Date(now - 60_000).toISOString(),
      dismissed: false,
    },
    {
      id: 'a2',
      severity: 'warning',
      title: 'SEC delays spot ETF decision',
      summary: 'Review period extended by 45 days.',
      source: 'CoinTelegraph',
      category: 'regulatory',
      suggestedAction: 'Monitor volatility',
      matchedKeywords: ['sec', 'etf'],
      detectedAt: new Date(now - 120_000).toISOString(),
      dismissed: false,
    },
    {
      id: 'a3',
      severity: 'info',
      title: 'CoinDesk publishes quarterly liquidity report',
      summary: 'Order book depth improved across BTC-USD markets.',
      source: 'CoinDesk',
      category: 'macro',
      suggestedAction: '',
      matchedKeywords: ['liquidity'],
      detectedAt: new Date(now - 180_000).toISOString(),
      dismissed: true,
    },
    {
      id: 'a4',
      severity: 'warning',
      title: 'Stablecoin depeg briefly widens spreads',
      summary: 'Arbitrage desks restored peg within 15 minutes.',
      source: 'The Block',
      category: 'exchange_incident',
      suggestedAction: 'Review stablecoin exposure',
      matchedKeywords: ['depeg', 'stablecoin'],
      detectedAt: new Date(now - 240_000).toISOString(),
      dismissed: false,
    },
  ];
};

const setupRoutes = (alerts = makeAlerts()) => {
  const sentinelService = createSentinelService(
    { to: () => ({ emit: () => {} }) },
    {
      readJSON: (file) => (path.basename(file) === 'sentinel-state.json' ? { alerts } : null),
      writeJSON: () => {},
      DATA_DIR: path.join(os.tmpdir(), `cm-sentinel-filters-${process.pid}-${Date.now()}`),
      getSentinelConfig: () => ({ enabled: false, feeds: [], keywords: { critical: [], warning: [], info: [] } }),
      fetchAllFeeds: async () => [],
    },
  );
  /** @type {Record<string, Function>} */
  const gets = {};
  registerSentinelRoutes(
    { get: (p, fn) => { gets[p] = fn; }, post() {}, put() {}, patch() {}, delete() {} },
    { sentinelService, getSentinelConfig: () => ({}), updateSentinelConfig: () => ({}) },
  );
  const invoke = (query = {}) => {
    const res = {
      statusCode: 200,
      body: null,
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; },
    };
    gets['/api/sentinel/alerts']({ query }, res);
    return res;
  };
  return { sentinelService, invoke };
};

describe('GET /api/sentinel/alerts query filters (q, source, category)', () => {
  it('filters by q across title, summary, source, category, suggestedAction, and matchedKeywords', () => {
    const { invoke } = setupRoutes();

    const byKeyword = invoke({ q: 'EXPLOIT' });
    assert.equal(byKeyword.statusCode, 200);
    assert.deepEqual(byKeyword.body.items.map(a => a.id), ['a1']);
    assert.equal(byKeyword.body.total, 1);

    const byAction = invoke({ q: 'stablecoin exposure' });
    assert.deepEqual(byAction.body.items.map(a => a.id), ['a4']);

    const bySummary = invoke({ q: 'order book depth' });
    assert.deepEqual(bySummary.body.items.map(a => a.id), ['a3']);
  });

  it('filters by exact case-insensitive source and category', () => {
    const { invoke } = setupRoutes();

    const bySource = invoke({ source: 'coindesk' });
    assert.deepEqual(bySource.body.items.map(a => a.id), ['a1', 'a3']);
    assert.equal(bySource.body.total, 2);

    const byCategory = invoke({ category: 'EXCHANGE_INCIDENT' });
    assert.deepEqual(byCategory.body.items.map(a => a.id), ['a1', 'a4']);
    assert.equal(byCategory.body.total, 2);

    // Partial source does not match exact source filter
    const partialSource = invoke({ source: 'Coin' });
    assert.deepEqual(partialSource.body.items, []);
    assert.equal(partialSource.body.total, 0);
  });

  it('combines q, source, category, severity, and pagination with accurate total', () => {
    const { invoke } = setupRoutes();

    const page1 = invoke({ category: 'exchange_incident', limit: '1', offset: '0' });
    assert.equal(page1.body.total, 2);
    assert.deepEqual(page1.body.items.map(a => a.id), ['a1']);

    const page2 = invoke({ category: 'exchange_incident', limit: '1', offset: '1' });
    assert.equal(page2.body.total, 2);
    assert.deepEqual(page2.body.items.map(a => a.id), ['a4']);

    const combined = invoke({ source: 'CoinDesk', severity: 'critical', q: 'btc' });
    assert.equal(combined.body.total, 1);
    assert.deepEqual(combined.body.items.map(a => a.id), ['a1']);
  });

  it('ignores blank whitespace-only filter params', () => {
    const { invoke } = setupRoutes();
    const res = invoke({ q: '   ', source: '', category: '  ' });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.total, 4);
  });
});
