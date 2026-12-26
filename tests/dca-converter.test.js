// @ts-check
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const fs = require('fs');
const os = require('os');
const path = require('path');
const { categorizeOrders } = require('../src/dca-legacy/dca-converter');

// issue #106 follow-up — a DCA→regime conversion must not silently drop
// 'awaiting_sell' / 'sell_failed' rows. Those represent a REAL filled buy whose
// sell is pending or failed (asset held with an open obligation), so they
// belong in the `pending` bucket alongside open-sell positions, not dropped.
describe('categorizeOrders (issue #106 follow-up)', () => {
  it('buckets pending and filled as before', () => {
    const { pending, filled, skipped } = categorizeOrders([
      { status: 'pending', orderId: 's1', buyQuantity: 0.01 },
      { status: 'filled', orderId: 's2', buyQuantity: 0.02 },
    ]);
    assert.equal(pending.length, 1);
    assert.equal(filled.length, 1);
    assert.equal(skipped, 0);
  });

  it('treats awaiting_sell and sell_failed as pending (real held positions)', () => {
    const { pending, filled, skipped } = categorizeOrders([
      { status: 'awaiting_sell', orderId: null, buyOrderId: 'b1', buyQuantity: 0.03 },
      { status: 'sell_failed', orderId: null, buyOrderId: 'b2', buyQuantity: 0.04, sellFailedReason: 'x' },
    ]);
    assert.equal(pending.length, 2, 'both must be migrated as pending, not dropped');
    assert.equal(filled.length, 0);
    assert.equal(skipped, 0);
    assert.deepEqual(pending.map(o => o.buyOrderId).sort(), ['b1', 'b2']);
  });

  it('skips consolidated source orders and counts truly-unknown statuses as skipped', () => {
    const { pending, filled, skipped } = categorizeOrders([
      { status: 'pending', consolidatedInto: 'merged-1', buyQuantity: 0.01 },
      { status: 'some_future_status', orderId: 'x', buyQuantity: 0.05 },
    ]);
    assert.equal(pending.length, 0);
    assert.equal(filled.length, 0);
    assert.equal(skipped, 2, 'consolidated + unknown both counted as skipped');
  });
});

// issue #414 — the DCA→Regime converter was never updated for the per-fund
// (multi-pair) data layout:
//   1. backupConversionFiles read `data/<exchange>/` while every write went to
//      `data/<exchange>/<pair>/`, so the advertised safety backup copied
//      nothing on any migrated install.
//   2. previewConversion/executeConversion/mergeToRegime took only `exchange`,
//      so converting a non-default fund rewrote the DEFAULT fund's ledger.
describe('dca-converter fund routing (issue #414)', () => {
  const DCA_CONVERTER = require.resolve('../src/dca-legacy/dca-converter');
  const DCA_STATE = require.resolve('../src/dca-legacy/dca-legacy-state');
  const REGIME_STATE_STORE = require.resolve('../src/regime/regime-state-store');
  const FILL_LEDGER = require.resolve('../src/ledger/fill-ledger');

  const fundPaths = require('../src/config/fund-paths');
  const configUtils = require('../src/config/config-utils');

  const EXCHANGE = 'coinbase';
  const DEFAULT_PAIR = 'BTC-USDC';
  const OTHER_PAIR = 'ETH-USDC';

  /** @type {string} */
  let tmpDir;
  /** @type {Array<{exchange: string, pair: string|undefined, enabled: boolean}>} */
  let enabledCalls;
  /** @type {Array<{exchange: string, pair: string, updates: Object}>} */
  let regimeConfigWrites;
  /** @type {Object} */
  let originals;
  /** @type {typeof import('../src/dca-legacy/dca-converter')} */
  let converter;

  const fundDir = (pair) => path.join(tmpDir, EXCHANGE, pair);

  /** Write the post-migration layout: every per-fund file under <exchange>/<pair>/. */
  const seedFund = (pair, { orders = [] } = {}) => {
    const dir = fundDir(pair);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
      orders,
      totalAllocated: 1000,
      initialAllocation: 0,
      usdcFundSize: 0,
      assetReserves: 0,
    }));
    fs.writeFileSync(path.join(dir, 'fill-ledger.json'), '[]');
    fs.writeFileSync(path.join(dir, 'regime-state.json'), JSON.stringify({
      position: { celestialBodies: [], totalAsset: 0, totalCostBasis: 0, _saveVersion: 1 },
      regime: { currentRegime: 'calm' },
    }));
    return dir;
  };

  const sampleOrders = (suffix) => ([
    {
      status: 'filled',
      orderId: `sell-done-${suffix}`,
      buyOrderId: `buy-done-${suffix}`,
      buyQuantity: 0.01,
      buyPrice: 50000,
      buyUSDC: 500,
      buyFees: 1,
      buyCostBasis: 501,
      sellQuantity: 0.01,
      sellPrice: 52000,
      sellFees: 1,
      createdAt: '2025-01-01T00:00:00.000Z',
      filledAt: '2025-01-02T00:00:00.000Z',
    },
    {
      status: 'pending',
      orderId: `sell-open-${suffix}`,
      buyOrderId: `buy-open-${suffix}`,
      buyQuantity: 0.02,
      buyPrice: 48000,
      buyUSDC: 960,
      buyFees: 2,
      buyCostBasis: 962,
      sellPrice: 51000,
      createdAt: '2025-02-01T00:00:00.000Z',
    },
  ]);

  const backupsIn = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir) : []).filter(f => f.includes('.backup-dca-convert-'));

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'critical-mass-dca-fund-'));
    enabledCalls = [];
    regimeConfigWrites = [];

    originals = {
      getExchangeDataDir: fundPaths.getExchangeDataDir,
      getDefaultPair: configUtils.getDefaultPair,
      getFundConfig: configUtils.getFundConfig,
      getRegimeConfig: configUtils.getRegimeConfig,
      setExchangeEnabled: configUtils.setExchangeEnabled,
      setFundEnabled: configUtils.setFundEnabled,
      loadRawConfig: configUtils.loadRawConfig,
      updateRegimeConfig: configUtils.updateRegimeConfig,
    };

    fundPaths.getExchangeDataDir = (exchange) => {
      const dir = path.join(tmpDir, exchange);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    };
    configUtils.getDefaultPair = () => DEFAULT_PAIR;
    configUtils.getFundConfig = (_exchange, pair) => ({ ...configUtils.DEFAULTS, productId: pair || DEFAULT_PAIR });
    configUtils.getRegimeConfig = () => ({ ...configUtils.REGIME_DEFAULTS, maxUsdcDeployed: 500 });
    // Never touch the real config.json from a test. dca-converter's local
    // setFundEnabled (issue #689) forwards to configUtils.setFundEnabled when
    // it has a pair, and to the 2-arg configUtils.setExchangeEnabled alias
    // (default fund) when it doesn't — stub both to keep tracking calls.
    configUtils.setExchangeEnabled = (exchange, enabled) => {
      enabledCalls.push({ exchange, pair: undefined, enabled });
      return { exchanges: {}, global: configUtils.GLOBAL_DEFAULTS };
    };
    configUtils.setFundEnabled = (exchange, pair, enabled) => {
      enabledCalls.push({ exchange, pair, enabled });
      return { exchanges: {}, global: configUtils.GLOBAL_DEFAULTS };
    };
    configUtils.loadRawConfig = () => ({ totalAllocation: 0 });
    configUtils.updateRegimeConfig = (exchange, pair, updates) => {
      regimeConfigWrites.push({ exchange, pair, updates });
      return { exchanges: {}, global: configUtils.GLOBAL_DEFAULTS };
    };

    // These modules destructure their collaborators at require time, so they
    // must be re-required AFTER the stubs are installed.
    for (const mod of [DCA_STATE, REGIME_STATE_STORE, FILL_LEDGER, DCA_CONVERTER]) delete require.cache[mod];
    converter = require('../src/dca-legacy/dca-converter');
  });

  afterEach(() => {
    fundPaths.getExchangeDataDir = originals.getExchangeDataDir;
    configUtils.getDefaultPair = originals.getDefaultPair;
    configUtils.getFundConfig = originals.getFundConfig;
    configUtils.getRegimeConfig = originals.getRegimeConfig;
    configUtils.updateRegimeConfig = originals.updateRegimeConfig;
    configUtils.setExchangeEnabled = originals.setExchangeEnabled;
    configUtils.setFundEnabled = originals.setFundEnabled;
    configUtils.loadRawConfig = originals.loadRawConfig;
    for (const mod of [DCA_STATE, REGIME_STATE_STORE, FILL_LEDGER, DCA_CONVERTER]) delete require.cache[mod];
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('backupConversionFiles resolves the per-fund directory, not the exchange directory', () => {
    seedFund(DEFAULT_PAIR);

    const { backupSuffix, backedUpFiles } = converter.backupConversionFiles(EXCHANGE, DEFAULT_PAIR);

    assert.match(backupSuffix, /^\.backup-dca-convert-\d+$/);
    assert.deepEqual(backedUpFiles, ['state.json', 'fill-ledger.json', 'regime-state.json']);
    for (const file of backedUpFiles) {
      assert.equal(
        fs.readFileSync(path.join(fundDir(DEFAULT_PAIR), file + backupSuffix), 'utf8'),
        fs.readFileSync(path.join(fundDir(DEFAULT_PAIR), file), 'utf8'),
      );
    }
    assert.deepEqual(backupsIn(path.join(tmpDir, EXCHANGE)), [], 'nothing must be written at the exchange level');
  });

  it('backupConversionFiles defaults to the exchange default pair when no pair is given', () => {
    seedFund(DEFAULT_PAIR);
    const { backedUpFiles } = converter.backupConversionFiles(EXCHANGE);
    assert.equal(backedUpFiles.length, 3);
    assert.equal(backupsIn(fundDir(DEFAULT_PAIR)).length, 3);
  });

  it('backupConversionFiles throws rather than returning an empty backup', () => {
    fs.mkdirSync(fundDir(OTHER_PAIR), { recursive: true });
    assert.throws(
      () => converter.backupConversionFiles(EXCHANGE, OTHER_PAIR),
      /refusing to convert without a rollback backup/,
    );
  });

  it('executeConversion backs up the per-fund files on a migrated install', () => {
    seedFund(DEFAULT_PAIR, { orders: sampleOrders('a') });

    const result = converter.executeConversion(EXCHANGE);

    assert.equal(result.success, true);
    assert.deepEqual(result.backedUpFiles, ['state.json', 'fill-ledger.json', 'regime-state.json']);
    for (const file of ['fill-ledger.json', 'regime-state.json']) {
      assert.ok(
        fs.existsSync(path.join(fundDir(DEFAULT_PAIR), file + result.backupDir)),
        `${file} must be backed up inside data/${EXCHANGE}/${DEFAULT_PAIR}/`,
      );
    }
    assert.deepEqual(backupsIn(path.join(tmpDir, EXCHANGE)), []);

    // The backup is a genuine rollback point: it predates the rewrite.
    assert.equal(fs.readFileSync(path.join(fundDir(DEFAULT_PAIR), `fill-ledger.json${result.backupDir}`), 'utf8'), '[]');
    const ledger = JSON.parse(fs.readFileSync(path.join(fundDir(DEFAULT_PAIR), 'fill-ledger.json'), 'utf8'));
    assert.ok(ledger.length > 0, 'conversion must have written synthetic fills');
  });

  it('executeConversion on a non-default pair leaves the default fund byte-identical', () => {
    seedFund(DEFAULT_PAIR, { orders: sampleOrders('btc') });
    seedFund(OTHER_PAIR, { orders: sampleOrders('eth') });

    const before = ['fill-ledger.json', 'regime-state.json', 'state.json'].map(
      f => fs.readFileSync(path.join(fundDir(DEFAULT_PAIR), f)),
    );

    const result = converter.executeConversion(EXCHANGE, OTHER_PAIR);
    assert.equal(result.success, true);

    const after = ['fill-ledger.json', 'regime-state.json', 'state.json'].map(
      f => fs.readFileSync(path.join(fundDir(DEFAULT_PAIR), f)),
    );
    assert.deepEqual(after, before, 'the running default fund must not be touched');
    assert.deepEqual(backupsIn(fundDir(DEFAULT_PAIR)), []);

    // ...and the requested fund IS converted.
    const ledger = JSON.parse(fs.readFileSync(path.join(fundDir(OTHER_PAIR), 'fill-ledger.json'), 'utf8'));
    assert.ok(ledger.some(f => f.orderId === 'buy-open-eth'), 'requested pair must receive the synthetic fills');
    assert.equal(backupsIn(fundDir(OTHER_PAIR)).length, 3);

    // The DCA engine disabled must be the converted fund, not the default one.
    assert.deepEqual(enabledCalls, [{ exchange: EXCHANGE, pair: OTHER_PAIR, enabled: false }]);
  });

  it('executeConversion throws without disabling the engine when there is nothing to back up', () => {
    seedFund(DEFAULT_PAIR, { orders: sampleOrders('btc') });
    fs.mkdirSync(fundDir(OTHER_PAIR), { recursive: true });

    assert.throws(
      () => converter.executeConversion(EXCHANGE, OTHER_PAIR),
      /refusing to convert without a rollback backup/,
    );
    assert.deepEqual(enabledCalls, [], 'DCA engine must stay enabled');
    assert.deepEqual(fs.readdirSync(fundDir(OTHER_PAIR)), [], 'no state may be written');
    assert.deepEqual(backupsIn(fundDir(DEFAULT_PAIR)), []);
  });

  it('refuses to convert or merge while a DCA buy awaits fill recovery (issue #963)', () => {
    const dir = seedFund(DEFAULT_PAIR, { orders: sampleOrders('btc') });
    const statePath = path.join(dir, 'state.json');
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    fs.writeFileSync(statePath, JSON.stringify({ ...state, pendingDcaBuy: { orderId: 'buy-pending', runId: 'daily-x' } }));
    const before = fs.readFileSync(statePath, 'utf8');

    assert.throws(() => converter.executeConversion(EXCHANGE, DEFAULT_PAIR), /buy-pending .*awaiting fill recovery/);
    assert.throws(() => converter.mergeToRegime(EXCHANGE, DEFAULT_PAIR), /awaiting fill recovery/);
    assert.equal(fs.readFileSync(statePath, 'utf8'), before, 'source state untouched');
    assert.deepEqual(enabledCalls, [], 'DCA engine must stay enabled');
  });

  it('mergeToRegime dates the attributed capital in capitalHistory (#3053)', (t) => {
    const { recordCapitalChange, averageDepositedCapital } = require('../src/ledger/deposited-capital');
    const day = (n) => Date.UTC(2025, 0, 1) + n * 86400000;
    const dir = seedFund(DEFAULT_PAIR, { orders: sampleOrders('cap') });
    const dcaPath = path.join(dir, 'state.json');
    const dca = JSON.parse(fs.readFileSync(dcaPath, 'utf8'));
    fs.writeFileSync(dcaPath, JSON.stringify({ ...dca, totalAllocated: 50000 }));
    const regimePath = path.join(dir, 'regime-state.json');
    fs.writeFileSync(regimePath, JSON.stringify({
      position: {
        celestialBodies: [], totalAsset: 0, totalCostBasis: 0, _saveVersion: 1,
        engineStartTime: day(0),
        depositedCapital: 100000,
        capitalHistory: [{ at: day(0), depositedCapital: 90000 }, { at: day(1), depositedCapital: 100000 }],
      },
      regime: { currentRegime: 'calm' },
    }));
    t.mock.method(Date, 'now', () => day(100));

    converter.mergeToRegime(EXCHANGE, DEFAULT_PAIR);

    const { position } = JSON.parse(fs.readFileSync(regimePath, 'utf8'));
    assert.deepEqual(position.capitalHistory.at(-1), { at: day(100), depositedCapital: 150000 });
    recordCapitalChange(position, 150000, 151000, day(300));
    const average = averageDepositedCapital(position.capitalHistory, day(0), day(365), 151000);
    const expected = (90000 * 1 + 100000 * 99 + 150000 * 200 + 151000 * 65) / 365;
    assert.ok(Math.abs(average - expected) < 0.005, `average ${average} != ${expected}`);
  });

  it('mergeToRegime adds no capitalHistory entry when it attributes nothing (#3053)', () => {
    const dir = seedFund(DEFAULT_PAIR, { orders: sampleOrders('none') });
    const regimePath = path.join(dir, 'regime-state.json');
    fs.writeFileSync(regimePath, JSON.stringify({
      position: {
        celestialBodies: [], totalAsset: 0, totalCostBasis: 0, _saveVersion: 1,
        depositedCapital: 1000,
        dcaImportedAllocation: 1000,
      },
      regime: { currentRegime: 'calm' },
    }));

    converter.mergeToRegime(EXCHANGE, DEFAULT_PAIR);

    const { position } = JSON.parse(fs.readFileSync(regimePath, 'utf8'));
    assert.equal(position.capitalHistory, undefined);
  });

  describe('a regime fund between cycles (#3172)', () => {
    const usedPosition = () => ({
      celestialBodies: [], totalAsset: 0, totalCostBasis: 0, _saveVersion: 1,
      engineStartTime: 1000, depositedCapital: 10000, cyclesCompleted: 8, activeCycleId: 'cycle-9', lifecycle: 'draining',
      capitalHistory: [{ at: 1000, depositedCapital: 8000 }, { at: 2000, depositedCapital: 10000 }],
    });
    const seedUsed = (position) => {
      const dir = seedFund(DEFAULT_PAIR, { orders: sampleOrders('used') });
      const file = path.join(dir, 'regime-state.json');
      fs.writeFileSync(file, JSON.stringify({ position, regime: { currentRegime: 'calm' }, tpOptimizer: { x: 1 }, sizeOptimizer: { y: 1 } }));
      return file;
    };

    it('previews a merge, and executeConversion merges even when asked to convert', () => {
      const file = seedUsed(usedPosition());

      const preview = converter.previewConversion(EXCHANGE, DEFAULT_PAIR);
      assert.equal(preview.merge, true);
      assert.equal(preview.existingBodies, 0);
      const result = converter.executeConversion(EXCHANGE, DEFAULT_PAIR);

      assert.equal(result.success, true);
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      const { position } = saved;
      assert.equal(position.depositedCapital, 11000, 'the converted 1000 is added to the fund principal');
      assert.deepEqual(position.capitalHistory.map((e) => e.depositedCapital), [8000, 10000, 11000]);
      assert.deepEqual(regimeConfigWrites.map((w) => w.updates), [{ depositedCapital: 11000 }]);
      assert.equal(position.engineStartTime, 1000);
      assert.equal(position.cyclesCompleted, 8);
      assert.equal(position.lifecycle, 'draining');
      assert.equal(position.activeCycleId, 'cycle-9');
      assert.equal(position.celestialBodies.length, 1);
      assert.deepEqual([saved.tpOptimizer, saved.sizeOptimizer], [{ x: 1 }, { y: 1 }]);
      assert.deepEqual(enabledCalls, [], 'a merge leaves the fund setting alone');
    });

    for (const [name, use] of /** @type {Array<[string, Object]>} */ ([
      ['a completed cycle', { cyclesCompleted: 1 }],
      ['an engine start', { engineStartTime: 1000 }],
      ['recorded principal', { depositedCapital: 500 }],
      ['a changed lifecycle', { lifecycle: 'closed' }],
    ])) {
      it(`treats ${name} as regime use`, () => {
        seedUsed({ celestialBodies: [], ...use });
        assert.equal(converter.previewConversion(EXCHANGE, DEFAULT_PAIR).merge, true);
      });
    }

    it('still converts a fund whose saved position was never used', () => {
      seedFund(DEFAULT_PAIR, { orders: sampleOrders('new') });
      assert.equal(converter.previewConversion(EXCHANGE, DEFAULT_PAIR).merge, false);
      fs.rmSync(path.join(fundDir(DEFAULT_PAIR), 'regime-state.json'));
      assert.equal(converter.previewConversion(EXCHANGE, DEFAULT_PAIR).merge, false);
    });
  });

  // 1000 is the creation seed (equal to the DCA allocation); 7000 exceeds it.
  for (const seed of [1000, 7000]) {
    it(`mergeToRegime neither double counts nor lowers a config-only principal of ${seed} (#3053)`, () => {
      configUtils.getRegimeConfig = () => ({ ...configUtils.REGIME_DEFAULTS, maxUsdcDeployed: 500, depositedCapital: seed });
      delete require.cache[DCA_CONVERTER];
      const dir = seedFund(DEFAULT_PAIR, { orders: sampleOrders('seed') });

      require('../src/dca-legacy/dca-converter').mergeToRegime(EXCHANGE, DEFAULT_PAIR);

      const { position } = JSON.parse(fs.readFileSync(path.join(dir, 'regime-state.json'), 'utf8'));
      assert.equal(position.depositedCapital, seed);
      assert.equal(position.capitalHistory, undefined);
    });
  }

  it('mergeToRegime backs up and merges into the requested fund only', () => {
    seedFund(DEFAULT_PAIR, { orders: sampleOrders('btc') });
    seedFund(OTHER_PAIR, { orders: sampleOrders('eth') });

    const before = fs.readFileSync(path.join(fundDir(DEFAULT_PAIR), 'regime-state.json'));

    const result = converter.mergeToRegime(EXCHANGE, OTHER_PAIR);

    assert.equal(result.success, true);
    assert.equal(result.backedUpFiles.length, 3);
    assert.equal(backupsIn(fundDir(OTHER_PAIR)).length, 3);
    assert.deepEqual(backupsIn(fundDir(DEFAULT_PAIR)), []);
    assert.deepEqual(fs.readFileSync(path.join(fundDir(DEFAULT_PAIR), 'regime-state.json')), before);

    const merged = JSON.parse(fs.readFileSync(path.join(fundDir(OTHER_PAIR), 'regime-state.json'), 'utf8'));
    assert.equal(merged.position.celestialBodies.length, 1, 'the one pending order becomes one body');
    // mergeToRegime is non-destructive — it must not disable any DCA fund.
    assert.deepEqual(enabledCalls, []);
  });

  it('mergeToRegime throws when there is nothing to back up', () => {
    fs.mkdirSync(fundDir(OTHER_PAIR), { recursive: true });
    assert.throws(
      () => converter.mergeToRegime(EXCHANGE, OTHER_PAIR),
      /refusing to convert without a rollback backup/,
    );
  });

  it('previewConversion reads the requested pair, not the default pair', () => {
    seedFund(DEFAULT_PAIR, { orders: sampleOrders('btc') });
    seedFund(OTHER_PAIR, { orders: [] });

    const preview = converter.previewConversion(EXCHANGE, OTHER_PAIR);

    assert.equal(preview.productId, OTHER_PAIR);
    assert.equal(preview.pending, 0);
    assert.equal(preview.filled, 0);
    assert.deepEqual(converter.previewConversion(EXCHANGE, DEFAULT_PAIR).sellOrderIds, ['sell-open-btc']);
  });

  // issue #2101 — a cancelled sell that executed part of its size has already
  // sold that asset (settleCancelledSell, #1887). Converting the row must not
  // hand it to the regime engine a second time.
  describe('DCA orders with already-executed partial sells (issue #2101)', () => {
    const near = (actual, expected, label) => assert.ok(
      Math.abs(actual - expected) < 1e-8, `${label}: expected ${expected}, got ${actual}`,
    );

    // DCA states frozen from the removed Simple DCA transitions (see the
    // fixture's header): 10 units bought for $1000 all-in $1001, 1 held back,
    // 9 on sell-1, which was cancelled after executing 4 units for $420.
    const { partialSellState } = require('./fixtures/dca-converter-partial-sells');

    // Unsold: 6 of 10 at $1001 all-in; realized: 419.58 - 400.40.
    const single = { qty: 6, cost: 600.6, pnl: 19.18, sellOrderId: 'sell-1', buyOrderId: 'buy-a' };
    const scenarios = {
      'sell_failed': {
        ...single,
        build: () => partialSellState('sellFailed'),
        linkedSell: { convert: 'sell-1', merge: 'sell-1' },
      },
      // The unsold remainder re-listed as sell-2.
      'retried pending': {
        ...single,
        build: () => partialSellState('retriedPending'),
        linkedSell: { convert: 'sell-2', merge: 'sell-1' },
      },
      // 20 units at $1901.90 all-in, 4 sold: the consolidated row keeps the
      // executed totals but no partialSellOrderIds.
      'consolidated': {
        qty: 16, cost: 1521.52, pnl: 39.2,
        build: () => partialSellState('consolidated'),
      },
    };

    /** @param {() => any} build returns the state.json contents to seed */
    const seedState = (build) => {
      const state = build();
      seedFund(DEFAULT_PAIR);
      fs.writeFileSync(path.join(fundDir(DEFAULT_PAIR), 'state.json'), JSON.stringify(state));
      return state;
    };
    const readJson = (file) => JSON.parse(fs.readFileSync(path.join(fundDir(DEFAULT_PAIR), file), 'utf8'));
    const freshPairs = () => {
      delete require.cache[FILL_LEDGER];
      return require('../src/ledger/fill-ledger')
        .createFillLedger(EXCHANGE, DEFAULT_PAIR, DEFAULT_PAIR, { quiet: true })
        .computeRealizedFromCyclePairs();
    };

    for (const [name, scenario] of Object.entries(scenarios)) {
      it(`previewConversion reports only the unsold remainder (${name})`, () => {
        seedState(scenario.build);

        const preview = converter.previewConversion(EXCHANGE, DEFAULT_PAIR);

        assert.equal(preview.pending, 1);
        near(preview.pendingBaseQty, scenario.qty, 'pendingBaseQty');
        near(preview.pendingCostBasis, scenario.cost, 'pendingCostBasis');
      });

      for (const [method, mode] of [['executeConversion', 'convert'], ['mergeToRegime', 'merge']]) {
        it(`${method} sizes the body from the unsold remainder and books the executed sell (${name})`, () => {
          seedState(scenario.build);
          const buyOrderId = readJson('state.json').orders.find(o => o.status !== 'consolidated').buyOrderId;
          const sellOrderId = ('sellOrderId' in scenario && scenario.sellOrderId) || `dca-partial-sell-${buyOrderId}`;

          converter[method](EXCHANGE, DEFAULT_PAIR);

          const { position } = readJson('regime-state.json');
          assert.equal(position.celestialBodies.length, 1);
          const [body] = position.celestialBodies;
          near(body.assetQty, scenario.qty, 'body.assetQty');
          near(body.costBasis, scenario.cost, 'body.costBasis');
          near(position.totalAsset, scenario.qty, 'position.totalAsset');
          near(position.totalCostBasis, scenario.cost, 'position.totalCostBasis');
          // The tranche still names the whole buy, with the sold part consumed,
          // so nothing later "recovers" the sold quantity into the body.
          near(body.buyOrders[0].assetQty - body.buyOrders[0].consumedQty, scenario.qty, 'open tranche');
          near(body.buyOrders[0].assetQty, scenario.qty + 4, 'tranche size');

          const pairs = freshPairs();
          near(pairs.heldOpenAssetQty, scenario.qty, 'heldOpenAssetQty');
          near(pairs.ledgerNetAsset, scenario.qty, 'ledgerNetAsset');
          near(pairs.realizedPnL, scenario.pnl, 'realizedPnL');
          assert.equal(pairs.realizedAssetPnL, 0, 'a partial books no holdback');
          assert.equal(pairs.unpairedSellQty, 0);

          const ledger = readJson('fill-ledger.json');
          const buy = ledger.find(f => f.side === 'buy');
          const sell = ledger.find(f => f.side === 'sell');
          assert.equal(ledger.length, 2);
          assert.equal(sell.orderId, sellOrderId);
          assert.equal(sell.cycleId, buy.cycleId, 'cycles are atomic');
          assert.equal(sell.partialFill, true);
          assert.equal(sell.bodyId, body.id);
          assert.equal(buy.bodyId, body.id);
          assert.deepEqual(buy.consumedBy, { [sellOrderId]: 4 });
          if ('linkedSell' in scenario && scenario.linkedSell) assert.equal(buy.sellOrderId, scenario.linkedSell[mode]);
        });

        it(`a replayed ${method} books the executed sell only once (${name})`, () => {
          const source = seedState(scenario.build);
          converter[method](EXCHANGE, DEFAULT_PAIR);
          const ledgerBefore = fs.readFileSync(path.join(fundDir(DEFAULT_PAIR), 'fill-ledger.json'), 'utf8');

          // Source cleanup lost: the same rows look importable again.
          fs.writeFileSync(path.join(fundDir(DEFAULT_PAIR), 'state.json'), JSON.stringify(source));
          converter[method](EXCHANGE, DEFAULT_PAIR);

          assert.equal(fs.readFileSync(path.join(fundDir(DEFAULT_PAIR), 'fill-ledger.json'), 'utf8'), ledgerBefore);
          const { position } = readJson('regime-state.json');
          assert.equal(position.celestialBodies.length, 1);
          near(position.totalAsset, scenario.qty, 'position.totalAsset');
          near(freshPairs().realizedPnL, scenario.pnl, 'realizedPnL');
        });
      }
    }

    it('creates no body when the executed sells cover the whole buy', () => {
      seedState(() => {
        const state = scenarios.sell_failed.build();
        Object.assign(state.orders[0], {
          executedSellQuantity: 10, executedSellValue: 1050, executedSellFees: 1.05,
          executedSellNetFees: 1.05, sellQuantity: 0,
        });
        return state;
      });

      const result = converter.mergeToRegime(EXCHANGE, DEFAULT_PAIR);

      assert.equal(result.summary.celestialBodies, 0);
      const pairs = freshPairs();
      assert.equal(pairs.heldOpenAssetQty, 0);
      assert.equal(pairs.ledgerNetAsset, 0);
      near(pairs.realizedPnL, 47.95, 'realizedPnL');
    });

    it('books a completed retry at what every sell actually received, not its last limit price', () => {
      // retried pending, then sell-2 filled its 5 units for $550 (fee $0.55).
      seedState(() => partialSellState('retriedThenFilled'));

      converter.executeConversion(EXCHANGE, DEFAULT_PAIR);

      // (420 + 550 - 0.97 fees) - 1001: the unsold 1 is zero-cost holdback
      near(freshPairs().realizedPnL, -31.97, 'realizedPnL');
    });
  });

  // issue #692 — mergeToRegime's ingestion loop had drifted from
  // executeConversion's: it never called startNewCycle() before the pending
  // buys and never stamped sellOrderId on a filled order's buy fill. Per
  // AGENTS.md, cycles are atomic buy(n)->sell(1); mixing a completed pair
  // into the same cycle as still-open pending buys left the completed
  // trade's sell unpaired (realizedPnL zeroed) and made the low sell-ratio
  // cycle look "active" to recalculateCycles(). Both loops now share
  // ingestDcaOrdersIntoLedger.
  describe('mergeToRegime keeps cycles atomic and pairs P&L correctly (issue #692)', () => {
    const mergeOrders = () => ([
      {
        status: 'filled',
        orderId: 'sell-done',
        buyOrderId: 'buy-done',
        buyQuantity: 0.01,
        buyPrice: 50100,
        buyUSDC: 501,
        buyFees: 0,
        buyCostBasis: 501,
        sellQuantity: 0.01,
        sellPrice: 51380,
        sellFees: 0,
        createdAt: '2025-01-01T00:00:00.000Z',
        filledAt: '2025-01-02T00:00:00.000Z',
      },
      {
        status: 'pending',
        orderId: 'sell-open',
        buyOrderId: 'buy-open',
        buyQuantity: 0.02,
        buyPrice: 48100,
        buyUSDC: 962,
        buyFees: 0,
        buyCostBasis: 962,
        sellPrice: 51000,
        createdAt: '2025-02-01T00:00:00.000Z',
      },
    ]);

    /** Rewrite ONLY state.json's orders — unlike seedFund(), this leaves the
     * fill ledger and regime state from a prior merge call untouched, so a
     * second mergeToRegime call can be checked for idempotent re-ingestion. */
    const reseedOrders = (pair, orders) => {
      fs.writeFileSync(path.join(fundDir(pair), 'state.json'), JSON.stringify({
        orders,
        totalAllocated: 1000,
        initialAllocation: 0,
        usdcFundSize: 0,
        assetReserves: 0,
      }));
    };

    it("does not mix a completed DCA trade into the pending buys' cycle, pairs its realized P&L, and is idempotent on re-run", () => {
      seedFund(DEFAULT_PAIR, { orders: mergeOrders() });

      const result = converter.mergeToRegime(EXCHANGE, DEFAULT_PAIR);
      assert.equal(result.success, true);
      assert.equal(result.summary.filledOrders, 1);
      assert.equal(result.summary.pendingOrders, 1);

      const ledger = JSON.parse(fs.readFileSync(path.join(fundDir(DEFAULT_PAIR), 'fill-ledger.json'), 'utf8'));
      const doneBuy = ledger.find(f => f.tradeId === 'dca-convert-buy-buy-done');
      const doneSell = ledger.find(f => f.tradeId === 'dca-convert-sell-sell-done');
      const openBuy = ledger.find(f => f.tradeId === 'dca-convert-buy-buy-open');
      assert.ok(doneBuy && doneSell && openBuy, 'all three synthetic fills must be ingested');

      // Cycles are atomic buy(n)->sell(1) (AGENTS.md) — the pending buy's
      // cycle must differ from the completed pair's cycle.
      assert.equal(doneBuy.cycleId, doneSell.cycleId, 'the completed buy and its sell share one cycle');
      assert.notEqual(openBuy.cycleId, doneBuy.cycleId, "the pending buy must not land in the completed trade's cycle");
      assert.equal(doneBuy.sellOrderId, 'sell-done', 'the filled buy must be linked to its own sell for cycle-pair accounting');

      // computeRealizedFromCyclePairs (the P&L source of truth) must pair the
      // completed trade instead of leaving its sell unpaired.
      delete require.cache[FILL_LEDGER];
      const { createFillLedger } = require('../src/ledger/fill-ledger');
      const freshLedger = createFillLedger(EXCHANGE, DEFAULT_PAIR, DEFAULT_PAIR, { quiet: true });
      const pairs = freshLedger.computeRealizedFromCyclePairs();
      assert.equal(pairs.realizedPnL, 12.8);
      assert.equal(pairs.heldOpenAssetQty, 0.02);
      assert.equal(pairs.unpairedSellQty, 0);

      // Re-run the merge over the SAME still-'filled'/'pending' DCA orders
      // (as if triggered again before/without the DCA-state cleanup step).
      // Every synthetic fill's tradeId already exists in the ledger, so
      // ingestFill reports ingested:false for all of them — filledIngested
      // must reflect that, not double-count the duplicate ingest attempt.
      reseedOrders(DEFAULT_PAIR, mergeOrders());
      const second = converter.mergeToRegime(EXCHANGE, DEFAULT_PAIR);
      assert.equal(second.summary.filledOrders, 0, 'a duplicate merge must not recount already-ingested filled orders');
    });

    // Codex review finding on the first version of this fix: the merge-mode
    // cycle-reuse check must test whether the ledger's active cycle is
    // actually COMPLETE (isCompletedCycle's sell-ratio threshold), not
    // merely whether it has any sell fill at all. A live engine's active
    // cycle with a partial TP fill (sell ratio well under the completion
    // threshold) is still the cycle #675's positionState.activeCycleId
    // names — starting a fresh cycle for merged-in pending buys would
    // orphan that persisted boundary from the very position it's meant to
    // track.
    it('reuses the active cycle for merged pending buys when it only has a partial (incomplete) sell, not only when it has zero sells', () => {
      seedFund(DEFAULT_PAIR, { orders: [] });

      // A live regime cycle already in progress: one buy fully deployed,
      // then a PARTIAL TP sell (10% of size) — well below isCompletedCycle's
      // 0.5 sell-ratio threshold, so this cycle is still active/incomplete,
      // exactly like a live engine's in-progress cycle with a partially
      // filled resting TP.
      const liveFills = [
        {
          tradeId: 'live-buy-1', orderId: 'live-buy-order-1', side: 'buy',
          price: 50000, size: 1.0, quoteAmount: 50000, netFee: 0,
          timestamp: Date.parse('2025-03-01T00:00:00.000Z'), cycleId: 'cycle-1',
        },
        {
          tradeId: 'live-sell-1', orderId: 'live-sell-order-1', side: 'sell',
          price: 51000, size: 0.1, quoteAmount: 5100, netFee: 0,
          timestamp: Date.parse('2025-03-02T00:00:00.000Z'), cycleId: 'cycle-1',
        },
      ];
      fs.writeFileSync(path.join(fundDir(DEFAULT_PAIR), 'fill-ledger.json'), JSON.stringify(liveFills));

      // One still-pending DCA order to merge in — no filled orders, so the
      // cycle-boundary decision under test isn't entangled with the
      // filled-loop's own startNewCycle() calls.
      reseedOrders(DEFAULT_PAIR, [mergeOrders()[1]]);

      const result = converter.mergeToRegime(EXCHANGE, DEFAULT_PAIR);
      assert.equal(result.success, true);
      assert.equal(result.summary.pendingOrders, 1);

      const ledger = JSON.parse(fs.readFileSync(path.join(fundDir(DEFAULT_PAIR), 'fill-ledger.json'), 'utf8'));
      const mergedBuy = ledger.find(f => f.tradeId === 'dca-convert-buy-buy-open');
      assert.ok(mergedBuy, 'the pending buy must be ingested');
      assert.equal(mergedBuy.cycleId, 'cycle-1', 'a still-active (partially-sold) cycle must be reused, not abandoned for a new one');
    });

    // Second codex review finding on the fix above: a persisted live-cycle
    // boundary (positionState.activeCycleId, #675) can name a cycle with NO
    // fills on disk yet -- e.g. immediately after an operator cycle reset,
    // which reserves the cycle NUMBER without writing any fill. A fresh
    // fillLedger instance built only from on-disk fills can't see that
    // reservation, so its own monotonic cycle counter could coincidentally
    // reassign that exact (empty, reserved) cycle ID to an unrelated
    // completed DCA pair being imported -- corrupting the persisted
    // boundary the next engine restart restores.
    it('reserves the persisted active-cycle boundary before importing, so a completed DCA pair cannot collide with it', () => {
      seedFund(DEFAULT_PAIR, { orders: [] });

      const regimeStatePath = path.join(fundDir(DEFAULT_PAIR), 'regime-state.json');
      const regimeState = JSON.parse(fs.readFileSync(regimeStatePath, 'utf8'));
      regimeState.position.activeCycleId = 'cycle-5';
      fs.writeFileSync(regimeStatePath, JSON.stringify(regimeState));

      reseedOrders(DEFAULT_PAIR, mergeOrders()); // one filled + one pending

      const result = converter.mergeToRegime(EXCHANGE, DEFAULT_PAIR);
      assert.equal(result.success, true);

      const ledger = JSON.parse(fs.readFileSync(path.join(fundDir(DEFAULT_PAIR), 'fill-ledger.json'), 'utf8'));
      const doneBuy = ledger.find(f => f.tradeId === 'dca-convert-buy-buy-done');
      const doneSell = ledger.find(f => f.tradeId === 'dca-convert-sell-sell-done');
      const openBuy = ledger.find(f => f.tradeId === 'dca-convert-buy-buy-open');
      assert.ok(doneBuy && doneSell && openBuy, 'all three synthetic fills must be ingested');

      // The completed pair must NOT be assigned the reserved persisted cycle.
      assert.notEqual(doneBuy.cycleId, 'cycle-5', "a completed DCA pair must not collide with the reserved persisted cycle's ID");
      // The still-open pending buy IS the fund's actual live position, and
      // belongs in the reserved boundary.
      assert.equal(openBuy.cycleId, 'cycle-5');

      // The persisted boundary must still correctly name the cycle that now
      // holds the fund's open position, for the next engine restart's
      // restorePersistedCycleId to restore the right cycle.
      const mergedRegimeState = JSON.parse(fs.readFileSync(regimeStatePath, 'utf8'));
      assert.equal(mergedRegimeState.position.activeCycleId, 'cycle-5');
      const [converted] = mergedRegimeState.position.celestialBodies;
      assert.equal(converted.buyOrders[0].filledAt, Date.parse(mergeOrders()[1].createdAt), 'an old buy keeps its own date');
    });

    // Third codex review finding: a completed DCA order can legitimately
    // hold back more than half its bought asset (config.holdbackPercent >
    // 50, mirrored here by a sellQuantity well under half the buyQuantity).
    // With no persisted position.activeCycleId and no pre-existing ledger
    // activity, the cycle the filled loop just created for that trade must
    // never be mistaken for a genuine pre-existing "live" cycle merely
    // because its sell ratio reads as "incomplete" under the 0.5 threshold
    // -- that would mix the pending buys into an already-closed trade's
    // cycle, reintroducing this issue's original bug.
    it('never reuses a just-completed high-holdback DCA trade as the "live" cycle for pending buys', () => {
      seedFund(DEFAULT_PAIR, { orders: [] }); // no persisted activeCycleId, empty ledger

      const highHoldbackOrders = [
        {
          status: 'filled',
          orderId: 'sell-holdback',
          buyOrderId: 'buy-holdback',
          buyQuantity: 1.0,
          buyPrice: 50000,
          buyUSDC: 50000,
          buyFees: 0,
          buyCostBasis: 50000,
          // 70% holdback: sold well under half of what was bought, so
          // isCompletedCycle's 0.5 sell-ratio threshold alone would read
          // this closed trade's own cycle as "incomplete".
          sellQuantity: 0.3,
          sellPrice: 51000,
          sellFees: 0,
          createdAt: '2025-01-01T00:00:00.000Z',
          filledAt: '2025-01-02T00:00:00.000Z',
        },
        mergeOrders()[1], // the one pending order
      ];
      reseedOrders(DEFAULT_PAIR, highHoldbackOrders);

      const result = converter.mergeToRegime(EXCHANGE, DEFAULT_PAIR);
      assert.equal(result.success, true);
      assert.equal(result.summary.filledOrders, 1);
      assert.equal(result.summary.pendingOrders, 1);

      const ledger = JSON.parse(fs.readFileSync(path.join(fundDir(DEFAULT_PAIR), 'fill-ledger.json'), 'utf8'));
      const holdbackBuy = ledger.find(f => f.tradeId === 'dca-convert-buy-buy-holdback');
      const openBuy = ledger.find(f => f.tradeId === 'dca-convert-buy-buy-open');
      assert.ok(holdbackBuy && openBuy);
      assert.notEqual(
        openBuy.cycleId,
        holdbackBuy.cycleId,
        'the pending buy must land in a fresh cycle, not the just-closed high-holdback trade\'s cycle',
      );
    });

    // Fourth codex review finding: the same high-holdback misjudgment can
    // happen with a cycle left on disk by an EARLIER merge/execute run, not
    // just one created by the current call — load()'s own heuristic (no
    // persisted activeCycleId to trust outright) can restore straight to
    // that old closed trade's cycle, and a ratio-only check would still
    // misjudge it as open.
    it('never reuses an already-closed high-holdback cycle left on disk by an earlier run', () => {
      seedFund(DEFAULT_PAIR, { orders: [] });

      // Pre-existing ledger, as if an earlier merge already imported one
      // high-holdback completed trade into cycle-1 (70% held back, buy
      // sellOrderId already linked to its sell — genuinely closed).
      const priorFills = [
        {
          tradeId: 'dca-convert-buy-buy-old', orderId: 'buy-old', side: 'buy',
          price: 50000, size: 1.0, quoteAmount: 50000, netFee: 0,
          timestamp: Date.parse('2025-01-01T00:00:00.000Z'), cycleId: 'cycle-1',
          sellOrderId: 'sell-old',
        },
        {
          tradeId: 'dca-convert-sell-sell-old', orderId: 'sell-old', side: 'sell',
          price: 51000, size: 0.3, quoteAmount: 15300, netFee: 0,
          timestamp: Date.parse('2025-01-02T00:00:00.000Z'), cycleId: 'cycle-1',
        },
      ];
      fs.writeFileSync(path.join(fundDir(DEFAULT_PAIR), 'fill-ledger.json'), JSON.stringify(priorFills));

      // No persisted activeCycleId this run either — only a new pending
      // order to merge in.
      reseedOrders(DEFAULT_PAIR, [mergeOrders()[1]]);

      const result = converter.mergeToRegime(EXCHANGE, DEFAULT_PAIR);
      assert.equal(result.success, true);
      assert.equal(result.summary.pendingOrders, 1);

      const ledger = JSON.parse(fs.readFileSync(path.join(fundDir(DEFAULT_PAIR), 'fill-ledger.json'), 'utf8'));
      const openBuy = ledger.find(f => f.tradeId === 'dca-convert-buy-buy-open');
      assert.ok(openBuy);
      assert.notEqual(
        openBuy.cycleId,
        'cycle-1',
        'the pending buy must not land in a prior run\'s already-closed high-holdback cycle',
      );
    });

    // Fifth codex review finding: regime-state.json must never name the OLD
    // cycle boundary while the ledger already reflects the new one --
    // restorePersistedCycleId would trust the stale marker on the next
    // engine start. Since issue #860 the import transaction publishes ledger
    // and regime state together; this still checks the corrected boundary is
    // saved alongside the ledger write, not only as part of the final save.
    it('persists a corrected active-cycle boundary immediately, not only at the end of the merge', () => {
      seedFund(DEFAULT_PAIR, { orders: [] });
      reseedOrders(DEFAULT_PAIR, mergeOrders()); // one filled + one pending, no persisted boundary yet

      // Stub regime-state-store's saveFundRegimeState to record every call's
      // activeCycleId, then force dca-converter to be re-required so its
      // own destructured reference binds to the stub (mirrors this file's
      // own "destructured at require time" re-require pattern above).
      delete require.cache[REGIME_STATE_STORE];
      const regimeStateStore = require('../src/regime/regime-state-store');
      const originalSaveFundRegimeState = regimeStateStore.saveFundRegimeState;
      const calls = [];
      regimeStateStore.saveFundRegimeState = (exchange, pair, state) => {
        calls.push(state.position.activeCycleId);
        return originalSaveFundRegimeState(exchange, pair, state);
      };

      let freshConverter;
      try {
        delete require.cache[FILL_LEDGER];
        delete require.cache[DCA_CONVERTER];
        freshConverter = require('../src/dca-legacy/dca-converter');

        const result = freshConverter.mergeToRegime(EXCHANGE, DEFAULT_PAIR);
        assert.equal(result.success, true);
      } finally {
        regimeStateStore.saveFundRegimeState = originalSaveFundRegimeState;
      }

      // At least two saves: the immediate boundary-correction save, and the
      // final comprehensive save with the merged celestial bodies appended.
      assert.ok(calls.length >= 2, `expected an early boundary-correction save plus the final save, got ${calls.length}`);
      // The FIRST save must already carry the corrected boundary ('cycle-2'
      // — the new cycle the pending buy landed in, since the filled order's
      // own cycle-1 closed it) -- not only the last one -- so a crash right
      // after it still leaves regime-state.json consistent with the ledger.
      assert.equal(calls[0], 'cycle-2', 'the first saveFundRegimeState call must already carry the corrected boundary');
    });
  });

  // issue #860 — the import rewrote ledger, regime position and DCA source
  // state one file at a time, so a failure at the last write left the import
  // committed on one side and retryable on the other; each retry appended a
  // duplicate body and attributed the DCA allocation again. The import is now
  // one recoverable transaction (src/dca-legacy/dca-conversion-transaction.js).
  describe('DCA imports are recoverable and idempotent (issue #860)', () => {
    const txn = require('../src/dca-legacy/dca-conversion-transaction');
    const FILES = ['fill-ledger.json', 'regime-state.json', 'state.json'];

    const pendingOrder = {
      status: 'pending',
      orderId: 'sell-open',
      buyOrderId: 'buy-open',
      buyQuantity: 0.02,
      buyPrice: 48000,
      buyUSDC: 960,
      buyFees: 0,
      buyCostBasis: 960,
      sellPrice: 51000,
      createdAt: '2025-02-01T00:00:00.000Z',
    };

    /** The issue's reproduction: one pending buy, DCA allocation 1000, an
     * existing stopped regime fund with 2000 deposited. */
    const seedIssueFund = (lifecycle) => {
      const dir = seedFund(DEFAULT_PAIR, { orders: [{ ...pendingOrder }] });
      fs.writeFileSync(path.join(dir, 'regime-state.json'), JSON.stringify({
        position: { lifecycle, celestialBodies: [], totalAsset: 0, totalCostBasis: 0, depositedCapital: 2000, _saveVersion: 1 },
        regime: { currentRegime: 'calm' },
      }));
      return dir;
    };

    const read = (file) => fs.readFileSync(path.join(fundDir(DEFAULT_PAIR), file), 'utf8');
    const snapshot = () => Object.fromEntries(FILES.map((f) => [f, read(f)]));
    const journalPath = () => path.join(fundDir(DEFAULT_PAIR), txn.JOURNAL_FILENAME);
    const stagingDirs = () => fs.readdirSync(fundDir(DEFAULT_PAIR)).filter((n) => n.startsWith(txn.STAGING_PREFIX));

    /** Make every rename onto ONE live target fail until restored — a real
     * write failure at that publication boundary (staging writes elsewhere
     * are unaffected). */
    const failPublishOf = (file) => {
      const target = path.join(fundDir(DEFAULT_PAIR), file);
      const original = fs.renameSync;
      fs.renameSync = (from, to) => {
        if (to === target) {
          const err = /** @type {any} */ (new Error(`EIO: injected write failure on ${file}`));
          err.code = 'EIO';
          throw err;
        }
        return original(from, to);
      };
      return () => { fs.renameSync = original; };
    };

    /** The whole position + source + ledger, checked together. */
    const assertSingleImport = () => {
      const regime = JSON.parse(read('regime-state.json')).position;
      const state = JSON.parse(read('state.json'));
      const ledger = JSON.parse(read('fill-ledger.json'));
      assert.equal(regime.celestialBodies.length, 1, 'one body per imported buy');
      assert.equal(regime.totalAsset, 0.02);
      assert.equal(regime.totalCostBasis, 960);
      assert.equal(regime.depositedCapital, 3000, 'the DCA allocation is attributed exactly once');
      assert.equal(regime.dcaImportedAllocation, 1000);
      assert.deepEqual(state.orders.map((o) => o.status), ['migrated_to_regime']);
      assert.equal(ledger.length, 1);
      assert.equal(ledger[0].bodyId, regime.celestialBodies[0].id, 'ledger annotation names the one body');
      assert.equal(fs.existsSync(journalPath()), false);
      assert.deepEqual(stagingDirs(), []);
    };

    /** Re-require after changing a config stub (collaborators are
     * destructured at require time). */
    const reloadConverter = () => {
      for (const mod of [DCA_STATE, REGIME_STATE_STORE, FILL_LEDGER, DCA_CONVERTER]) delete require.cache[mod];
      converter = require('../src/dca-legacy/dca-converter');
    };

    it('reproduction: a failed source-state write is recovered, and retries add no body or capital', () => {
      seedIssueFund();
      const restore = failPublishOf('state.json');
      let err;
      try {
        assert.throws(() => converter.mergeToRegime(EXCHANGE, DEFAULT_PAIR), (e) => { err = e; return true; });
      } finally {
        restore();
      }
      assert.equal(err.recoveryPending, true);
      assert.match(err.message, /interrupted while publishing/);

      // The fund is gated: journal retained, source still on disk as pending.
      assert.equal(txn.hasPendingDcaImport(EXCHANGE, DEFAULT_PAIR), true);
      assert.equal(JSON.parse(read('state.json')).orders[0].status, 'pending');

      // Operator retries the import: recovery completes the interrupted one,
      // and nothing is left to import.
      const retry = converter.mergeToRegime(EXCHANGE, DEFAULT_PAIR);
      assert.equal(retry.noop, true);
      assert.equal(retry.summary.capitalAttributed, 0);
      assertSingleImport();

      // A further retry of the completed request changes nothing at all.
      const before = snapshot();
      assert.equal(converter.mergeToRegime(EXCHANGE, DEFAULT_PAIR).noop, true);
      assert.deepEqual(snapshot(), before);
    });

    // #1809 — restoring a snapshot under a retained publishing journal let the
    // next fund start roll the superseded import forward over the restore.
    it('a publishing journal blocks snapshots and restores until recovery; then the older snapshot stays restored (#1809)', async () => {
      const backup = require('../src/backup/backup-service');
      const { createFundStateBackupAsync } = require('./helpers/fund-state-backup');
      seedIssueFund();
      const baseConfigFile = path.join(tmpDir, 'base-config.json');
      fs.writeFileSync(baseConfigFile, JSON.stringify({ exchanges: { [EXCHANGE]: { pairs: { [DEFAULT_PAIR]: {} } } } }));
      const paths = { dataDir: tmpDir, baseConfigFile };
      const preImport = await createFundStateBackupAsync({ paths, now: new Date('2026-10-01T00:00:00.000Z'), maxBackups: 1 });
      assert.equal(preImport.success, true, preImport.error);
      const original = snapshot();

      // Persistent publication failure through the real conversion.
      const restore = failPublishOf('state.json');
      try {
        assert.throws(() => converter.mergeToRegime(EXCHANGE, DEFAULT_PAIR), /interrupted while publishing/);
      } finally {
        restore();
      }
      const withJournal = () => ({ ...snapshot(), journal: fs.readFileSync(journalPath(), 'utf8') });
      const mixed = withJournal();
      assert.equal(JSON.parse(mixed.journal).status, 'publishing');
      assert.notEqual(mixed['regime-state.json'], original['regime-state.json'], 'the position was published');
      assert.equal(mixed['state.json'], original['state.json'], 'the source consumption was not');

      const refused = await createFundStateBackupAsync({ paths, now: new Date('2026-10-02T00:00:00.000Z'), maxBackups: 1 });
      assert.equal(refused.success, false);
      assert.equal(refused.code, 'dca-import-pending');
      assert.deepEqual((await backup.listFundStateBackupsAsync({ paths })).map((s) => s.snapshotId), [preImport.snapshotId], 'nothing published or pruned');

      const preflight = await backup.checkFundStateRestorePreconditionsAsync(preImport.snapshotId, EXCHANGE, DEFAULT_PAIR, { paths });
      assert.equal(preflight.ok, false);
      assert.equal(preflight.code, 'dca-import-pending');
      assert.equal((await backup.restoreFundStateBackupAsync(preImport.snapshotId, EXCHANGE, DEFAULT_PAIR, { paths })).code, 'dca-import-pending');
      assert.deepEqual(withJournal(), mixed, 'journal and accounting byte-identical');

      // Ordinary recovery completes the import; the older snapshot now restores
      // and a later fund start has nothing to replay over it.
      assert.equal(txn.recoverDcaImport(EXCHANGE, DEFAULT_PAIR).action, 'rolled-forward');
      assertSingleImport();
      const restored = await backup.restoreFundStateBackupAsync(preImport.snapshotId, EXCHANGE, DEFAULT_PAIR, { paths });
      assert.equal(restored.success, true, JSON.stringify(restored));
      assert.deepEqual(snapshot(), original);
      assert.deepEqual(txn.recoverDcaImport(EXCHANGE, DEFAULT_PAIR), { recovered: false });
      assert.deepEqual(snapshot(), original, 'the superseded import is not replayed');
    });

    it('rolls forward a draining fund import after a stopped status poll (#3327)', async () => {
      const { registerRegimeIpcHandlers } = require('../src/ipc/regime-ipc-handlers');
      const { IPC_CHANNELS } = require('../src/ipc/ipc-protocol');
      const store = require('../src/regime/regime-state-store');
      seedIssueFund(store.LIFECYCLE.DRAINING);
      const restore = failPublishOf('regime-state.json');
      try {
        assert.throws(() => converter.mergeToRegime(EXCHANGE, DEFAULT_PAIR), /interrupted while publishing/);
      } finally {
        restore();
      }
      const beforePoll = snapshot();
      const journal = fs.readFileSync(journalPath(), 'utf8');
      const handlers = new Map();
      registerRegimeIpcHandlers({ onRequest: (channel, handler) => handlers.set(channel, handler) }, {
        regimeEngines: new Map(),
        resolvePair: (_exchange, pair) => pair,
        fundKey: (exchange, pair) => `${exchange}:${pair}`,
        getStartStatus: () => null,
        getMarketDataService: () => null,
        isDryRunFund: () => false,
        closeDrainedEmptyPosition: store.closeDrainedEmptyPosition,
        LIFECYCLE: store.LIFECYCLE,
        saveRegimeRunningFlag: () => assert.fail('status must not change the running flag'),
      });
      const reply = await handlers.get(IPC_CHANNELS.REGIME_STATUS)({}, EXCHANGE, DEFAULT_PAIR);
      assert.equal(reply.success, true);
      assert.deepEqual(snapshot(), beforePoll);
      assert.equal(fs.readFileSync(journalPath(), 'utf8'), journal);
      assert.equal(txn.recoverDcaImport(EXCHANGE, DEFAULT_PAIR).action, 'rolled-forward');
      assertSingleImport();
    });

    for (const file of FILES) {
      it(`an interruption publishing ${file} leaves a recoverable journal; recovery + retry yield one import`, () => {
        seedIssueFund();
        const original = snapshot();
        const restore = failPublishOf(file);
        try {
          assert.throws(() => converter.mergeToRegime(EXCHANGE, DEFAULT_PAIR), /interrupted while publishing/);
        } finally {
          restore();
        }
        assert.equal(txn.hasPendingDcaImport(EXCHANGE, DEFAULT_PAIR), true, 'fund must stay gated');
        // Files before the failed boundary are published, the rest untouched.
        const idx = FILES.indexOf(file);
        for (const f of FILES.slice(idx)) assert.equal(read(f), original[f], `${f} must not be published yet`);
        for (const f of FILES.slice(0, idx)) assert.notEqual(read(f), original[f], `${f} was published`);

        // Startup-style recovery (no import request) completes it, idempotently.
        assert.equal(txn.recoverDcaImport(EXCHANGE, DEFAULT_PAIR).action, 'rolled-forward');
        assert.deepEqual(txn.recoverDcaImport(EXCHANGE, DEFAULT_PAIR), { recovered: false });
        assertSingleImport();

        const before = snapshot();
        assert.equal(converter.mergeToRegime(EXCHANGE, DEFAULT_PAIR).noop, true);
        assert.deepEqual(snapshot(), before);
      });
    }

    it('a failure while staging publishes nothing and leaves no journal', () => {
      seedIssueFund();
      const original = snapshot();
      configUtils.getRegimeConfig = () => { throw new Error('config unreadable'); };
      reloadConverter();
      assert.throws(() => converter.mergeToRegime(EXCHANGE, DEFAULT_PAIR), /config unreadable/);
      assert.deepEqual(snapshot(), original);
      assert.equal(fs.existsSync(journalPath()), false);
      assert.deepEqual(stagingDirs(), []);
    });

    it('a process interruption mid-staging is discarded by recovery without touching live files', () => {
      seedIssueFund();
      const original = snapshot();
      const id = '00000000-0000-4000-8000-000000000000';
      fs.writeFileSync(journalPath(), JSON.stringify({ version: 1, id, kind: 'merge', status: 'staging', entries: [] }));
      fs.mkdirSync(path.join(fundDir(DEFAULT_PAIR), `${txn.STAGING_PREFIX}${id}`));
      assert.equal(txn.hasPendingDcaImport(EXCHANGE, DEFAULT_PAIR), true);

      assert.equal(txn.recoverDcaImport(EXCHANGE, DEFAULT_PAIR).action, 'discarded');
      assert.deepEqual(snapshot(), original);
      assert.deepEqual(stagingDirs(), []);
      // ...and the import can then run normally.
      converter.mergeToRegime(EXCHANGE, DEFAULT_PAIR);
      assertSingleImport();
    });

    it('recovery refuses to overwrite a target changed outside the import and keeps the gate', () => {
      seedIssueFund();
      const restore = failPublishOf('state.json');
      try {
        assert.throws(() => converter.mergeToRegime(EXCHANGE, DEFAULT_PAIR));
      } finally {
        restore();
      }
      fs.writeFileSync(path.join(fundDir(DEFAULT_PAIR), 'state.json'), JSON.stringify({ orders: [], totalAllocated: 7 }));
      assert.throws(() => txn.recoverDcaImport(EXCHANGE, DEFAULT_PAIR), /changed outside the DCA import/);
      assert.equal(txn.hasPendingDcaImport(EXCHANGE, DEFAULT_PAIR), true);
      assert.throws(() => converter.mergeToRegime(EXCHANGE, DEFAULT_PAIR), /could not be recovered/);
    });

    it('a replay over still-pending source orders (lost cleanup) adds no body and no capital', () => {
      seedIssueFund();
      converter.mergeToRegime(EXCHANGE, DEFAULT_PAIR);
      assertSingleImport();
      const ledgerBefore = read('fill-ledger.json');

      // Simulate a source state that still shows the order as importable.
      const state = JSON.parse(read('state.json'));
      state.orders[0].status = 'pending';
      fs.writeFileSync(path.join(fundDir(DEFAULT_PAIR), 'state.json'), JSON.stringify(state));

      const replay = converter.mergeToRegime(EXCHANGE, DEFAULT_PAIR);
      assert.equal(replay.summary.celestialBodies, 0);
      assert.equal(replay.summary.capitalAttributed, 0);
      assertSingleImport();
      assert.equal(read('fill-ledger.json'), ledgerBefore, 'accounting annotations unchanged');
    });

    it('merge mirrors the converted depositedCapital into config.json (#2517)', () => {
      seedIssueFund();
      converter.mergeToRegime(EXCHANGE, DEFAULT_PAIR);
      assert.deepEqual(regimeConfigWrites, [{ exchange: EXCHANGE, pair: DEFAULT_PAIR, updates: { depositedCapital: 3000 } }]);
      assert.equal(JSON.parse(read('regime-state.json')).position.depositedCapital, 3000);
    });

    it('a later merge attributes only allocation growth past the recorded watermark', () => {
      seedIssueFund();
      converter.mergeToRegime(EXCHANGE, DEFAULT_PAIR);
      const state = JSON.parse(read('state.json'));
      state.totalAllocated = 1500;
      state.orders.push({ ...pendingOrder, orderId: 'sell-open-2', buyOrderId: 'buy-open-2', buyUSDC: 500, buyCostBasis: 500, buyQuantity: 0.01 });
      fs.writeFileSync(path.join(fundDir(DEFAULT_PAIR), 'state.json'), JSON.stringify(state));

      const second = converter.mergeToRegime(EXCHANGE, DEFAULT_PAIR);
      assert.equal(second.summary.capitalAttributed, 500);
      const regime = JSON.parse(read('regime-state.json')).position;
      assert.equal(regime.depositedCapital, 3500);
      assert.equal(regime.celestialBodies.length, 2);
    });

    it('a repeated completed executeConversion is a no-op that keeps the regime state', () => {
      seedFund(DEFAULT_PAIR, { orders: sampleOrders('x') });
      const first = converter.executeConversion(EXCHANGE, DEFAULT_PAIR);
      assert.equal(first.summary.celestialBodies, 1);
      const before = snapshot();
      enabledCalls.length = 0;

      const replay = converter.executeConversion(EXCHANGE, DEFAULT_PAIR);
      assert.equal(replay.noop, true);
      assert.deepEqual(snapshot(), before);
      assert.deepEqual(enabledCalls, [], 'a no-op must not touch the DCA enabled setting');
    });

    it('an aborted executeConversion restores the original enabled setting (enabled fund)', () => {
      seedFund(DEFAULT_PAIR, { orders: sampleOrders('y') });
      configUtils.getFundConfig = (_exchange, pair) => ({ ...configUtils.DEFAULTS, productId: pair || DEFAULT_PAIR, enabled: true });
      configUtils.getRegimeConfig = () => { throw new Error('config unreadable'); };
      reloadConverter();
      const original = snapshot();
      assert.throws(() => converter.executeConversion(EXCHANGE, DEFAULT_PAIR), /config unreadable/);
      assert.deepEqual(enabledCalls.map((c) => c.enabled), [false, true]);
      assert.deepEqual(snapshot(), original);
    });

    it('an aborted executeConversion never enables a fund that was disabled', () => {
      seedFund(DEFAULT_PAIR, { orders: sampleOrders('z') });
      configUtils.getFundConfig = (_exchange, pair) => ({ ...configUtils.DEFAULTS, productId: pair || DEFAULT_PAIR, enabled: false });
      configUtils.getRegimeConfig = () => { throw new Error('config unreadable'); };
      reloadConverter();
      assert.throws(() => converter.executeConversion(EXCHANGE, DEFAULT_PAIR), /config unreadable/);
      assert.deepEqual(enabledCalls.map((c) => c.enabled), [false]);
    });

    it('an executeConversion interrupted while publishing keeps the DCA engine disabled', () => {
      seedFund(DEFAULT_PAIR, { orders: sampleOrders('w') });
      configUtils.getFundConfig = (_exchange, pair) => ({ ...configUtils.DEFAULTS, productId: pair || DEFAULT_PAIR, enabled: true });
      reloadConverter();
      const restore = failPublishOf('state.json');
      try {
        assert.throws(() => converter.executeConversion(EXCHANGE, DEFAULT_PAIR), /interrupted while publishing/);
      } finally {
        restore();
      }
      assert.deepEqual(enabledCalls.map((c) => c.enabled), [false], 'recovery will complete the conversion');
      txn.recoverDcaImport(EXCHANGE, DEFAULT_PAIR);
      const state = JSON.parse(read('state.json'));
      assert.ok(state.orders.every((o) => o.status === 'migrated_to_regime'));
      assert.equal(JSON.parse(read('regime-state.json')).position.celestialBodies.length, 1);
    });

    it('leaves other funds byte-identical through failure and recovery', () => {
      seedIssueFund();
      seedFund(OTHER_PAIR, { orders: sampleOrders('other') });
      const other = FILES.map((f) => fs.readFileSync(path.join(fundDir(OTHER_PAIR), f), 'utf8'));
      const restore = failPublishOf('regime-state.json');
      try {
        assert.throws(() => converter.mergeToRegime(EXCHANGE, DEFAULT_PAIR));
      } finally {
        restore();
      }
      assert.equal(txn.hasPendingDcaImport(EXCHANGE, OTHER_PAIR), false);
      txn.recoverDcaImport(EXCHANGE, DEFAULT_PAIR);
      assert.deepEqual(FILES.map((f) => fs.readFileSync(path.join(fundDir(OTHER_PAIR), f), 'utf8')), other);
    });
  });
});
