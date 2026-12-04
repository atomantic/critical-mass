// @ts-check
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createCryptocomAdapter } = require('../../../src/adapters/cryptocom/api');

let keysPath;
let originalFetch;

beforeEach(() => {
  keysPath = path.join(os.tmpdir(), `cryptocom-order-keys-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(keysPath, JSON.stringify({ apiKey: 'test-api-key-123', apiSecret: 'test-api-secret-456' }));
  originalFetch = global.fetch;
});

afterEach(() => {
  global.fetch = originalFetch;
  fs.rmSync(keysPath, { force: true });
});

const stubProduct = (adapter) => {
  adapter.getProductIncrements = async () => ({
    baseIncrement: '0.001',
    quoteIncrement: '0.01',
    baseMinSize: '0.01',
  });
  adapter.getCurrentPrice = async () => 100;
};

describe('Crypto.com shared limit-order placement', () => {
  it('preserves buy/sell payload differences and post-only behavior', async () => {
    const adapter = createCryptocomAdapter(keysPath);
    stubProduct(adapter);
    const params = [];
    global.fetch = async (url, options) => {
      params.push(JSON.parse(options.body).params);
      return {
        ok: true,
        text: async () => JSON.stringify({ code: 0, result: { order_id: '12345678901234567' } }),
      };
    };

    const buy = await adapter.placeLimitBuy('BTC-USD', 0.0199, 100.019, { clientOrderId: 'caller-id-1058' });
    const sell = await adapter.placeLimitSell('BTC-USD', 0.0199, 100.019, { postOnly: false });

    assert.equal(buy.success, true);
    assert.equal(sell.success, true);
    assert.deepEqual(params.map(p => p.side), ['BUY', 'SELL']);
    assert.deepEqual(params.map(p => p.quantity), ['0.019', '0.019']);
    assert.deepEqual(params.map(p => p.price), ['100.01', '100.01']);
    assert.deepEqual(params[0].exec_inst, ['POST_ONLY']);
    assert.deepEqual(params[1].exec_inst, []);
    // A caller-supplied client id is sent verbatim (issue #1058); otherwise one is generated.
    assert.equal(params[0].client_oid, 'caller-id-1058');
    assert.equal(buy.clientOrderId, 'caller-id-1058');
    assert.match(params[1].client_oid, /^[0-9a-f]{32}$/);
  });

  it('keeps a non-object placement acknowledgement reconcilable by client order ID', async () => {
    const adapter = createCryptocomAdapter(keysPath);
    stubProduct(adapter);
    global.fetch = async () => ({ ok: true, text: async () => 'null' });

    const clientOrderId = 'placement-2320';
    await assert.rejects(
      () => adapter.placeLimitBuy('BTC-USD', 0.019, 100, { clientOrderId }),
      { status: 'unknown', unknownOutcome: true, clientOrderId },
    );
  });

  it('rejects an undersized sell before sending it to the exchange', async () => {
    const adapter = createCryptocomAdapter(keysPath);
    stubProduct(adapter);
    let fetchCount = 0;
    global.fetch = async () => { fetchCount++; throw new Error('must not fetch'); };

    const result = await adapter.placeLimitSell('BTC-USD', 0.0099, 100);

    assert.equal(result.success, false);
    assert.match(result.errorMessage, /below minimum 0.01/);
    assert.ok(Math.abs(result.baseSize - 0.009) < 1e-12);
    assert.equal(fetchCount, 0);
  });
});
