const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { redactEndpoint } = require('../scripts/lib/perf-metrics');

describe('perf-metrics endpoint labels', () => {
  it('keeps non-exchange API prefixes distinct', () => {
    assert.equal(redactEndpoint('GET', 'http://x/api/arbitrage/state?a=1'), 'GET /api/arbitrage/state?a');
    assert.equal(redactEndpoint('GET', 'http://x/api/btc-feed/candles'), 'GET /api/btc-feed/candles');
    assert.equal(redactEndpoint('GET', 'http://x/api/gateway/health'), 'GET /api/gateway/health');
    assert.equal(redactEndpoint('GET', 'http://x/api/legacy-dca/inventory'), 'GET /api/legacy-dca/inventory');
  });

  it('keeps the existing runs and prompts labels unchanged', () => {
    assert.equal(redactEndpoint('GET', 'http://x/api/runs/42'), 'GET /api/runs/42');
    assert.equal(redactEndpoint('GET', 'http://x/api/prompts/list'), 'GET /api/prompts/list');
  });

  it('collapses exchange-scoped routes to :exchange', () => {
    assert.equal(redactEndpoint('GET', 'http://x/api/coinbase/regime/status'), 'GET /api/:exchange/regime/status');
  });
});
