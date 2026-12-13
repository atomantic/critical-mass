const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { upDipPath } = require('./helpers/up-dip-path');
const golden = require('./fixtures/up-dip-backtest-golden.json');
const { buildFeatures, simulate, signalAgreement, gridPicker, parseArgs, main } = require('../scripts/backtest-up-dip');
const { UP_DIP_PARAMS, decideUpDip } = require('../src/updown/up-dip-setup');
const { createUpDipPaper } = require('../src/updown/up-dip-paper');

const r6 = (n) => Math.round(n * 1e6) / 1e6;
let candles, features;
before(() => {
  candles = upDipPath();
  features = buildFeatures(candles, UP_DIP_PARAMS);
});
const run = (minGainPct, options) => simulate(candles, features, 0, candles.length, { ...UP_DIP_PARAMS, minDropPct: 0.3, minGainPct }, options);
const simulations = new Map();
const baseline = (gain, halfSpread) => {
  const cacheKey = `${gain}:${halfSpread}`;
  if (!simulations.has(cacheKey)) simulations.set(cacheKey, run(gain, { halfSpread }));
  return simulations.get(cacheKey);
};
const key = (c) => `${c.openedAt}-${c.closedAt}-${c.reason}`;

describe('Up dip backtest costs', () => {
  for (const gain of [4, 40]) {
    it(`pins the zero-spread results after the hourly trend warms up (${gain}% target)`, () => {
      const { cycles, fills, maxDrawdown } = baseline(gain, 0);
      assert.deepEqual(cycles.map((c) => [c.openedAt, c.closedAt, c.reason, c.floor, r6(c.pnl)]), golden[gain].cycles);
      assert.equal(fills.length, golden[gain].fills);
      assert.equal(r6(maxDrawdown), golden[gain].maxDrawdown);
    });
  }

  it('charges both sides of a closed trade and one side of a settled one', () => {
    // Decide as if there were no spread, so both runs trade the same bars and only pricing differs.
    const spreadless = (input) => decideUpDip({ ...input, halfSpread: 0,
      position: input.position && { ...input.position, halfSpread: 0, cost: input.position.cost - 0.5 * input.halfSpread * input.position.contracts } });
    const seen = {};
    for (const gain of [4, 40]) {
      const free = baseline(gain, 0).cycles;
      const real = run(gain, { halfSpread: 35, decide: spreadless }).cycles;
      assert.deepEqual(real.map(key), free.map(key));
      real.forEach((c, i) => {
        const closed = c.reason === 'exit' || c.reason === 'end_of_period';
        assert.equal(r6(free[i].pnl - c.pnl), closed ? 35 : 17.5, `${c.reason} at ${c.closedAt}`);
        seen[c.reason] = (seen[c.reason] || 0) + 1;
      });
    }
    for (const reason of ['exit', 'knock_out_floor', 'knock_out_ceiling', 'expiry', 'end_of_period']) assert.ok(seen[reason] > 0, `no ${reason}: ${JSON.stringify(seen)}`);
  });

  it('waits longer to exit when the spread is real', () => {
    const exits = (h) => baseline(4, h).cycles.filter((c) => c.reason === 'exit');
    assert.ok(exits(35).length < exits(0).length);
    for (const c of exits(35)) assert.ok(c.pnl > 0);
  });

  it('defaults to $35 a side', () => {
    assert.deepEqual(run(4).cycles, baseline(4, 35).cycles);
    assert.notDeepEqual(run(4).cycles, baseline(4, 0).cycles);
  });

});

describe('listed floors in a backtest', () => {
  const expiry = Date.parse('2026-06-06T08:00:00Z');
  const orders = [{ range: [63300, 65300], expiry: '2026-06-06' }, { range: [64100, 64600], expiry: '2026-06-13' }];

  it('follow the week\'s grid and skip weeks without one', () => {
    const { cycles } = run(4, { halfSpread: 0, pick: gridPicker(orders) });
    assert.ok(cycles.length > 0);
    assert.ok(cycles.every((c) => c.floor % 400 === 100 && c.expiry === expiry));
  });

  it('are not taught by a $500 order', () => {
    const pick = gridPicker(orders);
    assert.equal(pick(64000, Date.parse('2026-06-08T00:00:00Z'), UP_DIP_PARAMS), null);
    assert.equal(pick(64000, Date.parse('2026-06-02T00:00:00Z'), UP_DIP_PARAMS).floor, 62500);
  });
});

describe('the report', () => {
  const build = (t, args) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'up-dip-report-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const at = (name) => path.join(dir, name);
    fs.writeFileSync(at('candles.json'), JSON.stringify(candles.slice(0, 3600)));
    fs.writeFileSync(at('orders.jsonl'), `${JSON.stringify({ range: [63300, 65300], expiry: '2026-06-06', fills: [{ side: 'buy', qty: 1, btc: 64300, amount: 501.99, time: '2026-06-02T10:00:00Z' }, { side: 'sell', qty: 1, btc: 64400, amount: 548.01, time: '2026-06-02T12:00:00Z', exit: 'closed' }], pnl: 46.02 })}\n`);
    main(['--candles', at('candles.json'), '--orders', at('orders.jsonl'), '--from', '2026-06-01T00:00:00Z', '--split', '2026-06-02T00:00:00Z', '--to', '2026-06-03T00:00:00Z', '--out', at('report.json'), ...args], () => {});
    return { dir, reportPath: at('report.json'), report: JSON.parse(fs.readFileSync(at('report.json'), 'utf8')) };
  };

  it('records its spread and listing, which the book passes on', t => {
    const { dir, reportPath, report } = build(t, []);
    assert.deepEqual([report.spread, report.listing], [35, 'legacy']);
    const book = createUpDipPaper({ getCandles: () => [], getHalfSpread: () => 0, statePath: path.join(dir, 'b.json'), writeJSON: () => {}, backtestPath: reportPath });
    assert.deepEqual([book.getStatus().backtest.spread, book.getStatus().backtest.listing], [35, 'legacy']);
  });

  it('takes both options', t => {
    const { report } = build(t, ['--spread', '0', '--listing', 'grid']);
    assert.deepEqual([report.spread, report.listing], [0, 'grid']);
  });

  for (const bad of [['--spread', 'x'], ['--spread', '-1'], ['--listing', 'any']]) {
    it(`refuses ${bad.join(' ')}`, () => assert.throws(() => parseArgs(bad), new RegExp(bad[0])));
  }

  it('from before costs reads as having no recorded spread', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'up-dip-report-'));
    fs.writeFileSync(path.join(dir, 'r.json'), JSON.stringify({ from: 'a', split: 'b', to: 'c', defaults: {} }));
    const book = createUpDipPaper({ getCandles: () => [], getHalfSpread: () => 0, statePath: path.join(dir, 'b.json'), writeJSON: () => {}, backtestPath: path.join(dir, 'r.json') });
    assert.deepEqual([book.getStatus().backtest.spread, book.getStatus().backtest.listing], [null, null]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('backtest parity with up-dip-paper (#2818)', () => {
  const MIN = 60_000;
  const EXPIRY = Date.parse('2026-06-06T08:00:00Z');
  const CONTRACT = { floor: 63000, ceiling: 65000, range: 2000, maxPayout: 1000, expiry: EXPIRY, expiryDate: '2026-06-06' };
  const bar = (ts, price, over = {}) => ({ timestamp: ts, open: price, high: price + 5, low: price - 5, close: price, ...over });

  it('suppresses features across >5 missing minutes in buildFeatures', () => {
    const t0 = Date.parse('2026-06-01T00:00:00Z');
    const c = Array.from({ length: 80 }, (_, i) => bar(t0 + (i < 60 ? i : i + 6) * MIN, 64000));
    const f = buildFeatures(c, UP_DIP_PARAMS);
    assert.notEqual(f[59], null, 'contiguous 60m window computes features');
    assert.equal(f[60], null, '6-minute gap suppresses features');
  });

  it('flushes higher-TF buckets immediately at bucket close in buildFeatures', () => {
    const t0 = Date.parse('2026-06-01T00:00:00Z');
    // 20 completed 15m buckets = 300 1m bars (indices 0..299); bar 299 closes the 20th 15m bucket.
    const c = Array.from({ length: 301 }, (_, i) => bar(t0 + i * MIN, 64000));
    const f = buildFeatures(c, UP_DIP_PARAMS);
    assert.equal(f[298].vs15m, null, 'only 19 completed 15m bars before closing minute');
    assert.equal(f[299].vs15m, 0, '20th 15m bar flushes immediately on its closing minute (index 299)');
  });

  it('settles expiry inside a gap using the nearer side and drops stale ENTER/ADD while keeping EXIT', () => {
    // 1. Contract expires inside a gap: expiry is 1m after bar 1 close and 10m before bar 2 open -> uses bar 1 close.
    const cExp = [
      bar(EXPIRY - 3 * MIN, 64000),
      bar(EXPIRY - 2 * MIN, 64100, { close: 64200 }),
      bar(EXPIRY + 10 * MIN, 64900), // gap spans EXPIRY
    ];
    const dExp = ({ position }, i) => (i === 0 && !position ? { action: 'ENTER', reasons: [], contract: CONTRACT } : { action: 'HOLD', reasons: [] });
    const resExp = simulate(cExp, cExp.map(() => null), 0, cExp.length, UP_DIP_PARAMS, { decide: dExp, halfSpread: 0 });
    assert.equal(resExp.cycles.length, 1);
    assert.equal(resExp.cycles[0].reason, 'expiry');
    assert.equal(resExp.cycles[0].closedAt, EXPIRY);
    assert.equal(resExp.cycles[0].exitPrice, 64200);
    assert.equal(resExp.cycles[0].uncertain, true);

    // 2. Gap drops pending ENTER/ADD, keeps pending EXIT.
    const t0 = Date.parse('2026-06-02T12:00:00Z');
    const cGap = [bar(t0, 64000), bar(t0 + 10 * MIN, 64000)];
    const dEnter = (_, i) => (i === 0 ? { action: 'ENTER', reasons: [], contract: CONTRACT } : { action: 'STAND_ASIDE', reasons: [] });
    assert.equal(simulate(cGap, [null, null], 0, 2, UP_DIP_PARAMS, { decide: dEnter, halfSpread: 0 }).fills.length, 0, 'ENTER dropped across gap');

    const cExit = [bar(t0, 64000), bar(t0 + MIN, 64000), bar(t0 + 11 * MIN, 64300)];
    const dExit = ({ position }, i) => (i === 0 ? { action: 'ENTER', reasons: [], contract: CONTRACT } : i === 1 && position ? { action: 'EXIT', reasons: [] } : { action: 'HOLD', reasons: [] });
    const resExit = simulate(cExit, [null, null, null], 0, 3, UP_DIP_PARAMS, { decide: dExit, halfSpread: 0 });
    assert.equal(resExit.cycles.length, 1);
    assert.equal(resExit.cycles[0].reason, 'exit');
    assert.equal(resExit.cycles[0].closedAt, t0 + 11 * MIN);
    assert.equal(resExit.cycles[0].exitPrice, 64300);
  });

  it('enforces px + halfSpread < contract.ceiling on ADD', () => {
    const t0 = Date.parse('2026-06-02T12:00:00Z');
    const c = [
      bar(t0, 64000),
      bar(t0 + MIN, 64000),
      bar(t0 + 2 * MIN, 64970, { high: 64980, low: 64960 }), // 64970 + 35 = 65005 >= ceiling 65000
    ];
    const decide = ({ position }, i) => {
      if (i === 0) return { action: 'ENTER', reasons: [], contract: CONTRACT };
      if (i === 1 && position) return { action: 'ADD', reasons: [], contract: CONTRACT };
      return { action: 'HOLD', reasons: [] };
    };
    const res = simulate(c, [null, null, null], 0, 3, UP_DIP_PARAMS, { decide, halfSpread: 35 });
    assert.deepEqual(res.fills.map(f => f.side), ['enter'], 'ADD blocked when px + halfSpread >= ceiling');
    const resZeroSpread = simulate(c, [null, null, null], 0, 3, UP_DIP_PARAMS, { decide, halfSpread: 0 });
    assert.deepEqual(resZeroSpread.fills.map(f => f.side), ['enter', 'add'], 'ADD allowed when px + halfSpread < ceiling');
  });

  it('asks a research rule once a bar (#2999)', () => {
    const t0 = Date.parse('2026-06-02T12:00:00Z');
    const c = [bar(t0, 64000), bar(t0 + MIN, 64000), bar(t0 + 2 * MIN, 64000)];
    const asked = [];
    simulate(c, [null, null, null], 0, 3, UP_DIP_PARAMS, { decide: (_, i) => { asked.push(i); return { action: 'HOLD', reasons: [] }; }, halfSpread: 0 });
    assert.deepEqual(asked, [0, 1, 2]);
  });

  it('passes halfSpread and pick into signalAgreement', () => {
    const t0 = Date.parse('2026-06-02T12:00:00Z');
    const c = [bar(t0, 64700)];
    const f = [{ timestamp: t0, price: 64700, green1m: true, rsi1m: 45, dropPct: 0.8, vs1m: 0.01, vs5m: -0.2, vs15m: -0.3, vs1h: -0.5, vs1d: -3 }];
    assert.equal(signalAgreement(c, f, [t0], UP_DIP_PARAMS, { halfSpread: 35 }), 1);
    assert.equal(signalAgreement(c, f, [t0], UP_DIP_PARAMS, { halfSpread: 35, pick: () => null }), 0, 'unlisted week returns no signal agreement');
    const seenSpread = [];
    const trackingPick = (price, now, params) => { seenSpread.push(price); return { ...CONTRACT }; };
    assert.equal(signalAgreement(c, f, [t0], UP_DIP_PARAMS, { halfSpread: 35, pick: trackingPick }), 1);
    assert.equal(seenSpread.length, 1);
  });
});
