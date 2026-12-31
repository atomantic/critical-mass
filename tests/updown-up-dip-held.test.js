const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createUpDipHeld } = require('../src/updown/up-dip-held');

const MIN = 60_000;
const NOW = Date.parse('2026-11-23T18:56:00Z');
const EXPIRY = Date.parse('2026-11-28T09:00:00Z');
/** Bought at 61,300: (61,300 − 59,800) × 0.5 + 1.99. */
const BUY = { floor: 59800, ceiling: 61800, contracts: 1, cost: 751.99 };
const latest = (price, over = {}) => ({ at: NOW, features: { price, vs1m: 0.1, vs1h: 0, green1m: true, dropPct: 0, vs15m: 0, rsi1m: 50, ...over } });

let dir, statePath, clock, candles, indexCandles, spread;
const readJSON = (p, d) => (fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : d);
const make = () => createUpDipHeld({
  statePath, readJSON, writeJSON: (p, d) => fs.writeFileSync(p, JSON.stringify(d)),
  getCandles: (tf) => indexCandles[tf] || [], getCoinbaseCandles: (tf) => candles[tf] || [], getHalfSpread: () => spread, clock: () => clock,
});
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'up-dip-held-'));
  statePath = path.join(dir, 'held.json');
  clock = NOW;
  candles = {};
  indexCandles = {};
  spread = 0;
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('operator-held Up contract', () => {
  it('is null until a fill is saved and null again once cleared', () => {
    const held = make();
    assert.equal(held.getStatus(latest(61300)), null);
    assert.equal(held.set(BUY).error, undefined);
    assert.equal(held.getStatus(latest(61300)).contracts, 1);
    held.clear();
    assert.equal(held.getStatus(latest(61300)), null);
  });

  it('quarantines corrupt held-contract state before a synchronous read or write can replace it', () => {
    const errors = [];
    const held = createUpDipHeld({
      statePath, readJSON, writeJSON: (p, d) => fs.writeFileSync(p, JSON.stringify(d)),
      getCandles: () => [], getHalfSpread: () => 0,
      logger: { warn: () => {}, error: (...args) => errors.push(args) },
    });
    const corrupt = '{broken held state';
    fs.writeFileSync(statePath, corrupt);
    assert.equal(held.getStatus(latest(61300)), null);
    const quarantined = fs.readdirSync(dir).find((name) => name.startsWith('held.json.corrupt-'));
    assert.ok(quarantined);
    assert.equal(fs.readFileSync(path.join(dir, quarantined), 'utf8'), corrupt);
    assert.equal(errors.length, 1);
  });

  it('accepts the configured weekly expiry date and preserves the tracked fill on a mismatch', () => {
    const held = make();
    assert.equal(held.set({ ...BUY, expiry: EXPIRY + MIN }).error, undefined);
    assert.equal(held.getStatus(latest(61300)).contract.expiry, EXPIRY);
    assert.match(held.set({ ...BUY, expiry: EXPIRY + 7 * 86_400_000 }).error, /expiry date/);
    assert.equal(held.getStatus(latest(61300)).contract.expiry, EXPIRY);
  });

  it('EXITs the operator at +4% of their own cost after fees, whatever the paper book holds', () => {
    const held = make();
    held.set(BUY);
    // Break-even 61,307.96; +4% of 751.99 needs about 61,368.12.
    assert.equal(held.getStatus(latest(61360)).decision.action, 'HOLD');
    const out = held.getStatus(latest(61375));
    assert.equal(out.decision.action, 'EXIT');
    assert.equal(out.pnl, 33.52);
  });

  it('closes at what the app would pay, not at the market', () => {
    const held = make();
    held.set(BUY);
    spread = 35;
    const s = held.getStatus(latest(61375));
    assert.equal(s.decision.action, 'HOLD');
    assert.equal(s.pnl, 16.02);
    assert.equal(s.pnlBeforeSpread, 33.52);
    assert.equal(s.halfSpread, 35);
    assert.equal(held.getStatus(latest(61404)).decision.action, 'EXIT');
  });

  it('asks for the spread of its own range', () => {
    const asked = [];
    const held = createUpDipHeld({ statePath, readJSON, writeJSON: (p, d) => fs.writeFileSync(p, JSON.stringify(d)), getCandles: () => [], getCoinbaseCandles: () => [], getHalfSpread: (range) => { asked.push(range); return 0; }, clock: () => clock });
    held.set({ floor: 61000, ceiling: 61500, contracts: 1, cost: 301.99 });
    held.getStatus(latest(61300));
    assert.ok(asked.length && asked.every((r) => r === 500));
  });

  it('refuses to be built without a spread source', () => {
    assert.throws(() => createUpDipHeld({ statePath, readJSON, writeJSON: () => {}, getCandles: () => [] }), TypeError);
  });

  it('names which source touched a bound', () => {
    const held = make();
    held.set(BUY);
    clock = NOW + 60 * MIN;
    const l = { ...latest(61300), at: clock };
    const low = { timestamp: NOW + 4 * MIN, low: 59790, high: 61300 };
    const reason = () => held.getStatus(l).decision.reasons[0];
    candles = { '1m': [low] };
    assert.equal(reason(), 'Coinbase touched the floor since this fill: the app may have knocked it out');
    indexCandles = { '1m': [low] };
    assert.match(reason(), /^Both touched the floor/);
    candles = {};
    assert.match(reason(), /^Crypto\.com index touched the floor/);
  });

  it('includes the 1m candle overlapping the opening fill but not older ones', () => {
    clock = NOW + 15_000;
    const held = make();
    held.set(BUY);
    const low = { low: 59_790, high: 61_300 };
    const timestamp = Math.floor(clock / MIN) * MIN;
    candles = { '1m': [{ ...low, timestamp: timestamp - MIN }] };
    assert.equal(held.getStatus(latest(61300)).decision.action, 'HOLD');
    candles = { '1m': [{ ...low, timestamp }] };
    assert.match(held.getStatus(latest(61300)).decision.reasons[0], /^Coinbase touched the floor/);
  });

  it('ignores a pre-entry wick in a 15m/1h candle that opened before the fill, but counts later bars', () => {
    clock = NOW + 15_000;
    const held = make();
    held.set(BUY);
    const low = { low: 59_790, high: 61_300 };
    for (const [tf, interval] of [['15m', 15 * MIN], ['1h', 60 * MIN]]) {
      const opening = Math.floor(clock / interval) * interval;
      assert.ok(opening < NOW);
      candles = { [tf]: [{ ...low, timestamp: opening }] };
      assert.equal(held.getStatus(latest(61300)).decision.action, 'HOLD');
      candles = { [tf]: [{ ...low, timestamp: opening + interval }] };
      assert.match(held.getStatus(latest(61300)).decision.reasons[0], /^Coinbase touched the floor/);
    }
    candles = {};
    indexCandles = { '1m': [{ ...low, timestamp: NOW }] };
    assert.match(held.getStatus(latest(61300)).decision.reasons[0], /^Crypto\.com index touched the floor/);
  });

  it('ignores an index substitute and index higher timeframes', () => {
    const held = make();
    held.set(BUY);
    clock = NOW + 60 * MIN;
    const low = { timestamp: NOW + 4 * MIN, low: 59790, high: 61300 };
    indexCandles = { '1m': [{ ...low, substitute: true }], '15m': [low], '1h': [low] };
    assert.equal(held.getStatus({ ...latest(61300), at: clock }).decision.action, 'HOLD');
  });

  it('remembers an index touch after it leaves the candle buffer and across a restart', () => {
    const held = make();
    held.set(BUY);
    clock = NOW + 10 * MIN;
    indexCandles = { '1m': [{ timestamp: NOW + 4 * MIN, low: 59790, high: 61300 }] };
    held.observe();
    indexCandles = { '1m': [] };
    clock = NOW + 240 * MIN;
    assert.match(make().getStatus({ ...latest(61300), at: clock }).decision.reasons[0], /^Crypto\.com index touched the floor/);
  });

  it('retains CHECK_APP after >3h when Coinbase touched floor/ceiling on the opening 1m bar (#2818)', () => {
    clock = NOW + 15_000;
    const held = make();
    held.set(BUY);
    const openBarTs = Math.floor(clock / MIN) * MIN;
    candles = { '1m': [{ timestamp: openBarTs, low: 59_790, high: 61_300 }] };
    held.observe();
    // Simulate >3h rollover: 1m buffer drops the opening bar, and 15m/1h ignore the opening bucket.
    candles = { '1m': [], '15m': [], '1h': [] };
    clock = NOW + 240 * MIN;
    const status = make().getStatus({ ...latest(61300), at: clock });
    assert.equal(status.decision.action, 'CHECK_APP');
    assert.match(status.decision.reasons[0], /^Coinbase touched the floor/);

    // Subsequent index touch is still observed and persisted alongside Coinbase, yielding Both after buffers clear.
    indexCandles = { '1m': [{ timestamp: clock - MIN, low: 59_790, high: 61_300 }] };
    held.observe();
    indexCandles = { '1m': [] };
    const bothStatus = make().getStatus({ ...latest(61300), at: clock });
    assert.equal(bothStatus.decision.action, 'CHECK_APP');
    assert.match(bothStatus.decision.reasons[0], /^Both touched the floor/);

    // A new fill starts clean without old coinbaseTouched.
    held.set(BUY);
    assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).held.coinbaseTouched, undefined);
  });

  it('upgrades a persisted ceiling touch to floor when a later floor touch occurs (#2818)', () => {
    const held = make();
    held.set(BUY);
    clock = NOW + 5 * MIN;
    candles = { '1m': [{ timestamp: NOW + MIN, low: 61_300, high: 61_850 }] };
    held.observe();
    assert.match(make().getStatus({ ...latest(61300), at: clock }).decision.reasons[0], /^Coinbase touched the ceiling/);

    clock = NOW + 10 * MIN;
    candles = { '1m': [{ timestamp: NOW + 6 * MIN, low: 59_750, high: 61_300 }] };
    held.observe();
    // Roll over all buffers after >3h: persisted floor wins over earlier ceiling.
    candles = { '1m': [], '15m': [], '1h': [] };
    clock = NOW + 240 * MIN;
    assert.match(make().getStatus({ ...latest(61300), at: clock }).decision.reasons[0], /^Coinbase touched the floor/);
  });

  it('observing writes only when there is something new, and nothing without a contract', () => {
    let writes = 0;
    const held = createUpDipHeld({ statePath, readJSON, writeJSON: (p, d) => { writes++; fs.writeFileSync(p, JSON.stringify(d)); }, getCandles: (tf) => indexCandles[tf] || [], getCoinbaseCandles: () => [], getHalfSpread: () => 0, clock: () => clock });
    held.observe();
    assert.equal(writes, 0);
    held.set(BUY);
    held.observe();
    assert.equal(writes, 1);
    clock = NOW + 10 * MIN;
    indexCandles = { '1m': [{ timestamp: NOW + 4 * MIN, low: 59790, high: 61300 }] };
    held.observe();
    held.observe();
    assert.equal(writes, 2);
    held.set(BUY);
    assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).held.indexTouched, undefined, 'a new fill starts clean');
  });

  it('waits for price back above the 1m EMA before EXIT', () => {
    const held = make();
    held.set(BUY);
    assert.equal(held.getStatus(latest(61375, { vs1m: -0.01 })).decision.action, 'HOLD');
  });

  it('never recommends ADD', () => {
    const held = make();
    held.set(BUY);
    assert.equal(held.getStatus(latest(60900)).decision.action, 'HOLD');
  });

  it('gives no advice on stale or missing features', () => {
    const held = make();
    held.set(BUY);
    clock = NOW + 4 * MIN;
    assert.equal(held.getStatus(latest(61375)).decision.action, 'STALE');
    assert.equal(held.getStatus(null).decision.action, 'STALE');
    assert.equal(held.getStatus(latest(61375)).pnl, null);
  });

  it('flags a floor or ceiling touch since the fill, from any candle buffer, and ignores earlier ones', () => {
    const held = make();
    held.set(BUY);
    clock = NOW + 60 * MIN;
    const l = { ...latest(61300), at: clock };
    candles = { '1m': [{ timestamp: NOW - MIN, low: 59000, high: 61300 }] };
    assert.equal(held.getStatus(l).decision.action, 'HOLD');
    candles = { '1h': [{ timestamp: NOW + 4 * MIN, low: 59790, high: 61300 }] };
    assert.equal(held.getStatus(l).decision.action, 'CHECK_APP');
    candles = { '15m': [{ timestamp: NOW + 4 * MIN, low: 61300, high: 61800 }] };
    assert.match(held.getStatus(l).decision.reasons[0], /ceiling/);
  });

  it('reports EXPIRED after the next Saturday expiry', () => {
    const held = make();
    held.set(BUY);
    assert.equal(held.getStatus(latest(61300)).contract.expiry, EXPIRY);
    clock = EXPIRY;
    assert.equal(held.getStatus({ ...latest(61300), at: EXPIRY }).decision.action, 'EXPIRED');
  });

  it('rejects input that cannot be a real fill and leaves the saved contract alone', () => {
    const held = make();
    held.set(BUY);
    const bad = [
      {}, { ...BUY, floor: 'x' }, { ...BUY, contracts: 0 }, { ...BUY, contracts: 1.5 }, { ...BUY, cost: -1 },
      { ...BUY, ceiling: 60800 }, // only 500 and 2000 ranges have verified pricing
      { ...BUY, contracts: 2, cost: 5000 }, // implies a price above the ceiling
      { ...BUY, cost: 1 }, // below the fee: implies a price under the floor
    ];
    for (const b of bad) assert.ok(held.set(b).error, JSON.stringify(b));
    assert.equal(held.getStatus(latest(61300)).cost, 751.99);
  });

  it('survives a restart and picks up a restored file', () => {
    make().set(BUY);
    const again = make();
    assert.equal(again.getStatus(latest(61300)).cost, 751.99);
    fs.rmSync(statePath);
    assert.equal(again.getStatus(latest(61300)), null);
  });
});

describe('/api/updown/up-dip/held', () => {
  const setup = (upDipHeld) => {
    const handlers = {};
    const reg = (m) => (route, h) => { handlers[`${m} ${route}`] = h; };
    require('../src/routes/updown-routes')({ get: reg('GET'), put: reg('PUT'), patch: reg('PATCH'), post: reg('POST'), delete: reg('DELETE') }, {
      updownService: { getTradeContext: () => ({}) }, candleCache: { getAllCandles: () => [] },
      readJSON: () => ({ trades: [], nextId: 1 }), writeJSON: () => {}, DATA_DIR: os.tmpdir(),
      upDipPaper: { getStatus: () => ({ latest: latest(61375) }) }, upDipHeld,
    });
    return async (key, body = {}, query = {}) => {
      const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
      await handlers[key]({ query, params: {}, body }, res);
      return res;
    };
  };
  it('saves, reports beside the paper book, and clears', async () => {
    const call = setup(make());
    assert.equal((await call('GET /api/updown/up-dip')).body.held, null);
    assert.equal((await call('PUT /api/updown/up-dip/held', BUY)).statusCode, 200);
    assert.equal((await call('GET /api/updown/up-dip')).body.held.decision.action, 'EXIT');
    assert.equal((await call('DELETE /api/updown/up-dip/held')).statusCode, 200);
    assert.equal((await call('GET /api/updown/up-dip')).body.held, null);
  });
  it('rejects conditional DELETE with 409 when openedAt does not match the tracked contract', async () => {
    const call = setup(make());
    assert.equal((await call('PUT /api/updown/up-dip/held', BUY)).statusCode, 200);
    const openedAt = (await call('GET /api/updown/up-dip')).body.held.openedAt;
    const stale = await call('DELETE /api/updown/up-dip/held', {}, { openedAt: String(openedAt - 1) });
    assert.equal(stale.statusCode, 409);
    assert.match(stale.body.error, /not the currently tracked contract/i);
    assert.ok((await call('GET /api/updown/up-dip')).body.held, 'contract should remain tracked after stale delete');
    assert.equal((await call('DELETE /api/updown/up-dip/held', {}, { openedAt: String(openedAt) })).statusCode, 200);
    assert.equal((await call('GET /api/updown/up-dip')).body.held, null);
  });
  it('answers 400 with the reason for bad input and 503 when not running', async () => {
    const bad = await setup(make())('PUT /api/updown/up-dip/held', { ...BUY, contracts: 0 });
    assert.equal(bad.statusCode, 400);
    assert.match(bad.body.error, /contracts/);
    assert.equal((await setup(null)('PUT /api/updown/up-dip/held', BUY)).statusCode, 503);
  });
});
