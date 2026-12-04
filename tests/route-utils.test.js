// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const fundPaths = require('../src/fund-paths');
const { fundRoute, getIPC, getSafeIPC } = require('../src/routes/route-utils');
const { DcaBusyError } = require('../src/fund-write-queue');

describe('getIPC', () => {
  it('returns only the exact exchange client', () => {
    const coinbase = { request: () => Promise.resolve() };
    const gemini = { request: () => Promise.resolve() };
    assert.equal(getIPC({ coinbase, gemini }, 'gemini'), gemini);
  });

  it('fails closed instead of falling back to Coinbase', () => {
    const coinbase = { request: () => Promise.resolve() };
    assert.throws(() => getIPC({ coinbase }, 'gemini'), /No IPC client for exchange: gemini/);
  });

  it('rejects inherited and malformed clients', () => {
    const inherited = Object.create({ coinbase: { request: () => Promise.resolve() } });
    assert.throws(() => getIPC(inherited, 'coinbase'), /No IPC client/);
    assert.throws(() => getIPC({ gemini: {} }, 'gemini'), /No IPC client/);
  });
});

describe('getSafeIPC', () => {
  it('returns the exact exchange client, same as getIPC', () => {
    const coinbase = { request: () => Promise.resolve() };
    const gemini = { request: () => Promise.resolve() };
    assert.equal(getSafeIPC({ coinbase, gemini }, 'gemini'), gemini);
  });

  it('returns a rejecting client instead of throwing when the exchange is missing', async () => {
    const coinbase = { request: () => Promise.resolve() };
    const safe = getSafeIPC({ coinbase }, 'gemini');
    assert.equal(typeof safe.request, 'function');
    await assert.rejects(() => safe.request(), /No IPC client for exchange: gemini/);
  });
});

describe('configured pair boundary', () => {
  it('validates exchange and pair before invoking the handler with the configured identity', async () => {
    const calls = [];
    const handler = fundRoute((req, res) => {
      calls.push(req.fund);
      return res.json(req.fund);
    });
        // Local: calls a route handler directly with exchange/pair arguments, not a request key.
    const invoke = async (exchange, pair) => {
      const res = {
        statusCode: 200,
        body: null,
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; },
      };
      await handler({ params: { exchange }, query: { pair } }, res, (error) => { throw error; });
      return res;
    };

    for (const pair of [undefined, '']) {
      const { statusCode, body } = await invoke('coinbase', pair);
      assert.equal(statusCode, 400);
      assert.equal(body.error, 'pair is required');
    }
    for (const pair of ['../keys', '%2e%2e%2fkeys', '/tmp/keys', ['BTC-USDC'], 'ETH-USDC']) {
      assert.equal((await invoke('coinbase', pair)).statusCode, 400);
    }
    assert.equal((await invoke('unknown', 'BTC-USDC')).statusCode, 400);
    assert.deepEqual(calls, []);

    const valid = await invoke('coinbase', 'btc-usdc');
    assert.equal(valid.statusCode, 200);
    assert.deepEqual(valid.body, { exchange: 'coinbase', pair: 'BTC-USDC' });
    assert.deepEqual(calls, [valid.body]);
  });

  it('maps a thrown fund write lock refusal (dca-busy) to 503 with Retry-After', async () => {
    const busy = new DcaBusyError('Queue full');
    const handler = fundRoute(() => { throw busy; });
    const headers = {};
    const res = {
      statusCode: 200,
      body: null,
      set(key, value) { headers[key] = value; },
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; },
    };
    await handler({ params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC' } }, res, (error) => { throw error; });

    assert.equal(res.statusCode, 503);
    assert.equal(headers['Retry-After'], '1');
    assert.deepEqual(res.body, { success: false, code: 'dca-busy', error: 'Queue full', retryAfter: 1 });
  });

  it('never resolves or creates a fund directory outside its exchange directory', (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fund-path-boundary-'));
    const originalGetExchangeDataDir = fundPaths.getExchangeDataDir;
    fundPaths.getExchangeDataDir = (exchange) => {
      const exchangeDir = path.join(root, exchange);
      fs.mkdirSync(exchangeDir, { recursive: true });
      return exchangeDir;
    };
    t.after(() => {
      fundPaths.getExchangeDataDir = originalGetExchangeDataDir;
      fs.rmSync(root, { recursive: true, force: true });
    });

    assert.throws(() => fundPaths.resolveFundDataDir('coinbase', '../keys'), /escapes exchange data directory/);
    assert.throws(() => fundPaths.getFundDataDir('coinbase', '/tmp/keys'), /escapes exchange data directory/);
    assert.equal(fs.existsSync(path.join(root, 'keys')), false);

    const valid = fundPaths.getFundDataDir('coinbase', 'BTC-USDC');
    assert.equal(valid, path.join(root, 'coinbase', 'BTC-USDC'));
    assert.equal(fs.existsSync(valid), true);
  });
});
