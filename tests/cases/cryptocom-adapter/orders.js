// @ts-check
const { fetchFixture, parseFixtureJson } = require('../../helpers/fetch-fixture');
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
    global.fetch = fetchFixture(async (url, options) => {
      params.push(parseFixtureJson(options.body).params);
      return {
        ok: true,
        text: async () => JSON.stringify({ code: 0, result: { order_id: '12345678901234567' } }),
      };
    });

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

  it('sends a limit buy that may fill at once without POST_ONLY', async () => {
    const adapter = createCryptocomAdapter(keysPath);
    stubProduct(adapter);
    const params = [];
    global.fetch = fetchFixture(async (_url, options) => {
      params.push(parseFixtureJson(options.body).params);
      return { ok: true, text: async () => JSON.stringify({ code: 0, result: { order_id: '12345678901234567' } }) };
    });

    const buy = await adapter.placeLimitBuy('BTC-USD', 0.02, 100, { postOnly: false });

    assert.equal(buy.success, true);
    assert.equal(params[0].side, 'BUY');
    assert.deepEqual(params[0].exec_inst, []);
  });

  it('keeps a non-object placement acknowledgement reconcilable by client order ID', async () => {
    const adapter = createCryptocomAdapter(keysPath);
    stubProduct(adapter);
    global.fetch = fetchFixture(async () => ({ ok: true, text: async () => 'null' }));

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

describe('Crypto.com cancelOrder refusal contract (issue #2809)', () => {
  it('resolves { success: false } for non-auth order-state refusals', async () => {
    const adapter = createCryptocomAdapter(keysPath);
    const cases = [
      { ok: true, status: 200, statusText: 'OK', body: { code: 316, message: 'NO_ACTIVE_ORDER' } },
      { ok: false, status: 500, statusText: 'Internal Server Error', body: { code: 316, message: 'NO_ACTIVE_ORDER' } },
      { ok: true, status: 200, statusText: 'OK', body: { code: 40401, message: 'NOT_FOUND' } },
      { ok: false, status: 404, statusText: 'Not Found', body: { message: 'Not Found' } },
      { ok: true, status: 200, statusText: 'OK', body: { code: 20001, message: 'ORDER_ALREADY_FILLED' } },
      { ok: true, status: 200, statusText: 'OK', body: { code: 20002, message: 'ORDER_ALREADY_CANCELLED' } },
      { ok: true, status: 200, statusText: 'OK', body: { code: 309, message: 'INVALID_ORDER_STATUS' } },
    ];

    for (const c of cases) {
      global.fetch = fetchFixture(async () => ({
        ok: c.ok,
        status: c.status,
        statusText: c.statusText,
        text: async () => JSON.stringify(c.body),
      }));
      const result = await adapter.cancelOrder('order-123');
      assert.deepEqual(result, { success: false }, `expected { success: false } for ${JSON.stringify(c.body)} (HTTP ${c.status})`);
    }
  });

  it('still rejects auth denials, rate limits, generic server errors, and transport failures', async () => {
    const adapter = createCryptocomAdapter(keysPath);
    const rejections = [
      { ok: true, status: 200, statusText: 'OK', body: { code: 40101, message: 'UNAUTHORIZED' }, match: { code: 40101 } },
      { ok: true, status: 200, statusText: 'OK', body: { code: 40103, message: 'IP_ILLEGAL' }, match: { code: 40103 } },
      { ok: true, status: 200, statusText: 'OK', body: { code: 40104, message: 'BAD_API_KEY_STATUS' }, match: { code: 40104 } },
      { ok: false, status: 401, statusText: 'Unauthorized', body: { message: 'Unauthorized' }, match: { status: 401 } },
      { ok: false, status: 403, statusText: 'Forbidden', body: { message: 'Forbidden' }, match: { status: 403 } },
      { ok: true, status: 200, statusText: 'OK', body: { code: 42901, message: 'TOO_MANY_REQUESTS' }, match: { status: 429 } },
      { ok: false, status: 503, statusText: 'Service Unavailable', body: { message: 'Service Unavailable' }, match: { status: 503 } },
      { ok: true, status: 200, statusText: 'OK', body: { code: 10001, message: 'SYS_ERROR' }, match: { code: 10001 } },
    ];

    for (const r of rejections) {
      global.fetch = fetchFixture(async () => ({
        ok: r.ok,
        status: r.status,
        statusText: r.statusText,
        text: async () => JSON.stringify(r.body),
      }));
      await assert.rejects(() => adapter.cancelOrder('order-123'), r.match);
    }

    global.fetch = async () => { throw new Error('socket hang up'); };
    await assert.rejects(() => adapter.cancelOrder('order-123'), { status: 'network' });
  });
});
