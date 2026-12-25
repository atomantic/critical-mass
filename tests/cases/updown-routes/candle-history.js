// @ts-check
/**
 * GET /api/updown/candles serves the charts: the selected venue's candles and the
 * other venue's closes for the overlay, each named, never mixed.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const registerUpdownRoutes = require('../../../src/updown').registerFeatureRoutes;
const { createUpDownService } = require('../../../src/updown/updown-service');
const { createPriceSources } = require('../../../src/updown/price-source');
const { TIMEFRAME_KEYS } = require('../../../src/storage/candle-aggregator');

const createFakeApp = () => {
  const handlers = {};
  const register = (method) => (route, handler) => {
    handlers[`${method} ${route}`] = handler;
  };
  return { handlers, get: register('GET'), put: register('PUT'), patch: register('PATCH'), post: register('POST'), delete: register('DELETE') };
};

const invoke = async (app, key, { query = {} } = {}) => {
  const res = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
  await app.handlers[key]({ body: {}, params: {}, query }, res, (err) => { throw err; });
  return res;
};

const candle = (timestamp, close) => ({ timestamp, open: close - 1, high: close + 1, low: close - 2, close, volume: 3 });

/** Coinbase closes at 100s, Crypto.com at 200s, so every value names its venue. */
const routesFor = ({ selected, saved = null, calls = null }) => {
  const priceSources = createPriceSources({
    candleCache: {
      getCandles: (exchange, tf) => {
        calls?.coinbase.push(tf);
        return exchange === 'coinbase' && tf === '1m'
          ? [candle(60_000, 101), candle(120_000, 102)]
          : exchange === 'coinbase' && tf === '5m'
            ? [candle(300_000, 105)]
            : [];
      },
      isSeeded: () => true,
    },
    cryptocomCandles: {
      getCandles: (tf) => {
        calls?.cryptocom.push(tf);
        return tf === '1m'
          ? [candle(60_000, 201), candle(120_000, 202)]
          : tf === '5m'
            ? [candle(300_000, 205)]
            : tf === '1h'
              ? [candle(0, 250)]
              : [];
      },
      isSeeded: () => true,
      isSubstituteLatest: () => false,
      getStatus: () => ({ substitutesLastHour: 0 }),
    },
  });
  const updownService = createUpDownService({ to: () => ({ emit: () => {} }) }, {
    readJSON: () => saved,
    writeJSON: () => {},
    DATA_DIR: '/tmp/updown-candle-history',
    priceSources,
    getPriceSource: () => selected,
  });
  const app = createFakeApp();
  registerUpdownRoutes(app, { updownService, providers: {}, writeJSON: () => {}, DATA_DIR: '/tmp/updown-candle-history' });
  return app;
};

describe('UpDown candle history', () => {
  it('GET /api/updown/candles returns active source and overlay closes', async () => {
    const res = await invoke(routesFor({ selected: 'cryptocom' }), 'GET /api/updown/candles');
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.source, 'cryptocom');
    assert.deepEqual(Object.keys(res.body.candles).sort(), [...TIMEFRAME_KEYS].sort());
    assert.deepEqual(res.body.candles['1m'], [candle(60_000, 201), candle(120_000, 202)]);
    assert.deepEqual(res.body.candles['1h'], [candle(0, 250)]);
    assert.equal(res.body.overlay.source, 'coinbase');
    assert.deepEqual(Object.keys(res.body.overlay.closes).sort(), [...TIMEFRAME_KEYS].sort());
    assert.deepEqual(res.body.overlay.closes['1m'], [{ timestamp: 60_000, close: 101 }, { timestamp: 120_000, close: 102 }]);
    assert.deepEqual(res.body.overlay.closes['1h'], []);

    const coinbase = await invoke(routesFor({ selected: 'coinbase' }), 'GET /api/updown/candles');
    assert.equal(coinbase.body.source, 'coinbase');
    assert.deepEqual(coinbase.body.candles['1m'].map(c => c.close), [101, 102]);
    assert.equal(coinbase.body.overlay.source, 'cryptocom');
    assert.deepEqual(coinbase.body.overlay.closes['1m'].map(c => c.close), [201, 202]);
  });

  it('an unreadable setting serves the paper history\'s source, else Coinbase, and says which', async () => {
    const stamped = await invoke(routesFor({ selected: null, saved: { formatVersion: 1, priceSource: 'cryptocom' } }), 'GET /api/updown/candles');
    assert.equal(stamped.body.source, 'cryptocom');
    assert.deepEqual(stamped.body.candles['1m'].map(c => c.close), [201, 202]);
    assert.equal(stamped.body.overlay.source, 'coinbase');

    const fresh = await invoke(routesFor({ selected: null }), 'GET /api/updown/candles');
    assert.equal(fresh.body.source, 'coinbase');
    assert.deepEqual(fresh.body.candles['1m'].map(c => c.close), [101, 102]);
    assert.equal(fresh.body.overlay.source, 'cryptocom');
    assert.deepEqual(fresh.body.overlay.closes['1m'].map(c => c.close), [201, 202]);
  });

  it('GET /api/updown/candles?tf=1m filters candles and overlay closes to only 1m', async () => {
    const calls = { coinbase: [], cryptocom: [] };
    const res = await invoke(routesFor({ selected: 'cryptocom', calls }), 'GET /api/updown/candles', {
      query: { tf: '1m' },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.source, 'cryptocom');
    assert.deepEqual(Object.keys(res.body.candles), ['1m']);
    assert.deepEqual(res.body.candles['1m'], [candle(60_000, 201), candle(120_000, 202)]);
    assert.equal(res.body.overlay.source, 'coinbase');
    assert.deepEqual(Object.keys(res.body.overlay.closes), ['1m']);
    assert.deepEqual(res.body.overlay.closes['1m'], [{ timestamp: 60_000, close: 101 }, { timestamp: 120_000, close: 102 }]);
    assert.deepEqual(calls.cryptocom, ['1m']);
    assert.deepEqual(calls.coinbase, ['1m']);
  });

  it('GET /api/updown/candles?tf=1m,5m&overlay=false skips overlay getCandles calls', async () => {
    for (const overlayVal of ['false', '0']) {
      const calls = { coinbase: [], cryptocom: [] };
      const res = await invoke(routesFor({ selected: 'cryptocom', calls }), 'GET /api/updown/candles', {
        query: { tf: '1m,5m', overlay: overlayVal },
      });
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.success, true);
      assert.equal(res.body.source, 'cryptocom');
      assert.deepEqual(Object.keys(res.body.candles), ['1m', '5m']);
      assert.deepEqual(res.body.candles['1m'].map(c => c.close), [201, 202]);
      assert.deepEqual(res.body.candles['5m'].map(c => c.close), [205]);
      assert.equal(res.body.overlay.source, 'coinbase');
      assert.deepEqual(res.body.overlay.closes, {});
      assert.deepEqual(calls.cryptocom, ['1m', '5m']);
      assert.deepEqual(calls.coinbase, []);
    }
  });

  it('GET /api/updown/candles deduplicates repeated tf values', async () => {
    const calls = { coinbase: [], cryptocom: [] };
    const res = await invoke(routesFor({ selected: 'coinbase', calls }), 'GET /api/updown/candles', {
      query: { tf: '1m,1m,5m' },
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(Object.keys(res.body.candles), ['1m', '5m']);
    assert.deepEqual(calls.coinbase, ['1m', '5m']);
    assert.deepEqual(calls.cryptocom, ['1m', '5m']);
  });

  it('GET /api/updown/candles rejects invalid or empty tf values with HTTP 400', async () => {
    const app = routesFor({ selected: 'coinbase' });
    for (const badTf of ['99m', '', '   ', '1m,', ',1m', '1m,,5m', '1m,99m', ['1m', '5m']]) {
      const res = await invoke(app, 'GET /api/updown/candles', { query: { tf: badTf } });
      assert.equal(res.statusCode, 400);
      assert.equal(res.body.success, false);
      assert.equal(typeof res.body.error, 'string');
      assert.match(res.body.error, /tf must be/i);
    }
  });
});
