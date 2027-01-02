// @ts-check
/**
 * Manual trade import — behavioral coverage for the operator-facing paths that
 * write the live fill ledger and place real exchange orders (issue #423).
 *
 * Every test runs against a real fill ledger and a real manual-trade store
 * rooted in a fresh tmpdir (fundPaths.getExchangeDataDir is patched, exactly as
 * tests/fill-ledger.test.js does) and a fake adapter. Nothing here touches an
 * exchange or a real data file.
 *
 * Accounting post-conditions follow AGENTS.md's P&L model: cycles are atomic
 * buy(n)->sell(1), imported reconciliation fills carry cycleId null so
 * recalculateCycles can place them, and a buy whose `sellOrderId` is absent is
 * an OPEN position. That last rule is why the failure paths assert the ledger
 * is untouched rather than merely that the call reported failure.
 */
const { fetchFixture } = require('./helpers/fetch-fixture');
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { createCoinbaseAdapter } = require('../src/adapters/coinbase/api');

const fundPaths = require('../src/config/fund-paths');
const originalGetExchangeDataDir = fundPaths.getExchangeDataDir;

const fillLedgerPath = require.resolve('../src/ledger/fill-ledger');
const { STATUS, recoveryClientOrderId } = require('../src/ledger/manual-trade-store');

const EXCHANGE = 'test-exchange';
const PAIR = 'BTC-USDC';

/** @type {string|null} */
let tmpDir = null;

/** Silent logger — these modules log on every success path. */
const silentLogger = () => ({ info: () => {}, warn: () => {}, error: () => {} });

/**
 * Build a fake exchange adapter.
 * `fillsByOrder` maps orderId -> fill array, or to an Error to make the fetch reject.
 * Real adapters report order/product identity on every fill and order record
 * (issue #1023), so by default missing orderId/productId are stamped onto
 * fills and order records default to a BTC-USDC buy. `stampIdentity: false`
 * returns the data exactly as given, for identity-verification tests.
 * @param {{fillsByOrder?: Record<string, Error|object[]>, orders?: Record<string, object>,
 *   placeResult?: Error|{success: boolean, orderId?: string, errorMessage?: string}, stampIdentity?: boolean}} [options]
 */
const createFakeAdapter = ({ fillsByOrder = {}, orders = {}, placeResult, stampIdentity = true } = {}) => {
  const calls = { getOrderFills: [], placeLimitBuy: [], getOrder: [] };
  return {
    calls,
    getOrderFills: async (orderId) => {
      calls.getOrderFills.push(orderId);
      const entry = fillsByOrder[orderId];
      if (entry instanceof Error) throw entry;
      if (!entry) return [];
      return stampIdentity ? entry.map((f) => ({ orderId, productId: PAIR, ...f })) : entry;
    },
    getOrder: async (orderId) => {
      calls.getOrder.push(orderId);
      const order = orders[orderId] || { status: 'OPEN', completionPercentage: 0 };
      return stampIdentity ? { productId: PAIR, side: 'buy', ...order } : order;
    },
    placeLimitBuy: async (productId, size, price, options) => {
      calls.placeLimitBuy.push({ productId, size, price, options });
      if (placeResult instanceof Error) throw placeResult;
      return placeResult || { success: true, orderId: `recovery-${calls.placeLimitBuy.length}` };
    },
  };
};

const makeFill = (overrides = {}) => ({
  tradeId: `trade-${Math.random().toString(36).slice(2)}`,
  side: 'buy',
  price: 100000,
  size: 0.001,
  commission: 0.1,
  totalCommission: 0.1,
  rebate: 0,
  liquidityIndicator: 'TAKER',
  tradeTime: '2026-09-01T12:00:00.000Z',
  ...overrides,
});

/** Yield one macrotask so concurrent imports interleave at every await. */
const sleepTick = () => new Promise((resolve) => setImmediate(resolve));

const readManualTradesFile = () => {
  const file = path.join(fundPaths.resolveFundDataDir(EXCHANGE, PAIR), 'manual-trades.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
};

const readRegimeStateFile = () => {
  const file = path.join(fundPaths.resolveFundDataDir(EXCHANGE, PAIR), 'regime-state.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
};

describe('Manual Trade Import', () => {
  const pendingBuyOrderIds = () => new Set(store.getAll().filter(t => t.status === STATUS.BUY_PENDING && t.buyOrderId).map(t => t.buyOrderId));
  /** @type {Object} */ let fillLedger;
  /** @type {Object} */ let store;

  /** Build an importer over the shared tmpdir-backed ledger + store. */
  const createImporter = (overrides = {}) => {
    const { createManualTradeImporter } = require('../src/ledger/manual-trade-import');
    return createManualTradeImporter({
      exchange: EXCHANGE,
      pair: PAIR,
      fillLedger,
      store,
      adapter: createFakeAdapter(),
      fundConfig: { productId: 'BTC-USDC' },
      logger: silentLogger(),
      ...overrides,
    });
  };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manual-trade-import-test-'));
    fundPaths.getExchangeDataDir = (exchange) => {
      const dir = path.join(String(tmpDir), exchange);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      return dir;
    };

    delete require.cache[fillLedgerPath];
    const { createFillLedger } = require('../src/ledger/fill-ledger');
    fillLedger = createFillLedger(EXCHANGE, 'BTC-USDC', PAIR);
    fillLedger.load();
    // Open a live cycle so the `cycleId === null` assertions below actually
    // bite: imported reconciliation fills can be days old and must never be
    // stamped with the live cycle (issue #108).
    fillLedger.startNewCycle();

    const { createManualTradeStore } = require('../src/ledger/manual-trade-store');
    store = createManualTradeStore(EXCHANGE, PAIR);
    store.load();
  });

  afterEach(() => {
    fundPaths.getExchangeDataDir = originalGetExchangeDataDir;
    if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = null;
    delete require.cache[fillLedgerPath];
  });

  it('rejects malformed imports before calling the adapter or writing state', async () => {
    const adapter = createFakeAdapter();
    const importer = createImporter({ adapter });
    const sell = { sellOrderId: 'sell-1' };
    const buy = { buyOrderId: 'buy-1' };
    const pair = { ...sell, ...buy };
    /** @type {Record<string, Array<[unknown, RegExp]>>} */
    const cases = {
      importSell: [
        ...[0, false, true, -1, NaN, Infinity, 'Infinity', '95000abc', [95000], {}, ' ']
          .map(recoveryBuyPrice => /** @type {[unknown, RegExp]} */ ([{ ...sell, recoveryBuyPrice }, /Invalid recoveryBuyPrice/])),
        [{ ...sell, recoveryBuyPrice: 95000, existingBuyOrderId: 'buy-1' }, /only one/],
        [{ ...sell, existingBuyOrderId: '  ' }, /existingBuyOrderId/],
        [{ ...sell, existingBuyOrderId: 123 }, /existingBuyOrderId/],
        [{ sellOrderId: {} }, /sellOrderId/],
      ],
      importBuy: [
        [{ buyOrderId: 123 }, /buyOrderId/],
        [{ buyOrderId: '  ' }, /buyOrderId/],
      ],
      importPair: [
        [{ ...pair, buyOrderId: ' sell-1 ' }, /must be different/],
        [{ ...pair, buyOrderId: [] }, /buyOrderId/],
        [{ ...pair, sellOrderId: null }, /sellOrderId/],
      ],
    };
    for (const [method, valid] of /** @type {const} */ ([['importSell', sell], ['importBuy', buy], ['importPair', pair]])) {
      /** @type {Array<[unknown, RegExp]>} */
      const invalidPayloads = [
        ...cases[method],
        [[], /plain object/],
        [null, /plain object/],
        [{ ...valid, note: { reason: 'rebalance' } }, /note/],
        [{ ...valid, note: 'a'.repeat(501) }, /note/],
      ];
      for (const [payload, error] of invalidPayloads) {
        const result = await importer[method](payload);
        assert.equal(result.success, false);
        assert.match(result.error, error);
      }
    }
    assert.deepEqual(adapter.calls, { getOrder: [], getOrderFills: [], placeLimitBuy: [] });
    assert.equal(fillLedger.getFillCount(), 0);
    assert.deepEqual(store.getAll(), []);
    assert.equal(readManualTradesFile(), null);
  });

  it('validates direct IPC payloads before loading trade state or running recovery', async () => {
    const { registerRegimeIpcHandlers } = require('../src/ipc/regime-ipc-handlers');
    const { IPC_CHANNELS } = require('../src/ipc/ipc-protocol');
    const handlers = new Map();
    let storeReads = 0;
    registerRegimeIpcHandlers({ onRequest: (channel, handler) => handlers.set(channel, handler) }, {
      resolvePair: (_exchange, pair) => pair,
      getManualTradeStore: () => { storeReads++; return store; },
      fundKey: () => assert.fail('invalid import reached fund setup and recovery'),
    });
    const call = (channel, payload) => handlers.get(channel)(payload, EXCHANGE, PAIR);
    const dismiss = IPC_CHANNELS.REGIME_DISMISS_FILLS;
    const malformedImports = [
      [IPC_CHANNELS.REGIME_MANUAL_TRADE, { sellOrderId: 'sell-1', recoveryBuyPrice: false }],
      [IPC_CHANNELS.REGIME_MANUAL_TRADE_BUY, { buyOrderId: 1 }],
      [IPC_CHANNELS.REGIME_MANUAL_TRADE_PAIR, { buyOrderId: 'same', sellOrderId: 'same' }],
    ];
    for (const [channel, payload] of malformedImports) {
      const result = await call(channel, payload);
      assert.equal(result.success, false);
      assert.equal(result.statusCode, 400);
    }
    for (const orderIds of [null, [], ['valid', null], [123], [{}], [''], ['   '], Array(1), Array(501).fill('id')]) {
      const result = await call(dismiss, { orderIds });
      assert.equal(result.success, false);
      assert.equal(result.statusCode, 400);
    }
    assert.equal(storeReads, 0);
    assert.equal(readManualTradesFile(), null);

    const orderIds = Array.from({ length: 500 }, (_, index) => `order-${index}`);
    const result = await call(dismiss, { orderIds: orderIds.map(id => ` ${id} `) });
    assert.equal(result.success, true);
    assert.equal(result.dismissed, 500);
    assert.deepEqual(readManualTradesFile().dismissedFillOrderIds, orderIds);
  });

  it('refuses a malformed adapter fill without acknowledging the import or touching the ledger (#875)', async () => {
    const adapter = createFakeAdapter({ fillsByOrder: { bad: [
      makeFill({ tradeId: 'good-1' }), makeFill({ tradeId: 'bad-1', price: 'invalid' }),
    ] } });
    const importer = createImporter({ adapter });
    const result = await importer.importBuy({ buyOrderId: 'bad', createBody: false });
    assert.equal(result.success, false);
    assert.match(result.error, /price/);
    assert.equal(fillLedger.getAllFills().length, 0, 'valid sibling not half-ingested');
  });

  it('replaces terminal coverage on manual import and preserves body ownership (#807)', async () => {
    fillLedger.ingestFill({ tradeId: 'synthetic-terminal-0.02', orderId: 'terminal',
      side: 'buy', size: 0.02, price: 2000, netFee: 0 });
    fillLedger.annotateFillsByOrderId('terminal', { bodyId: 'existing-body', isBodyOwned: true });
    fillLedger.persist();
    const adapter = createFakeAdapter({ fillsByOrder: { terminal: [{ tradeId: 'real-terminal',
      orderId: 'terminal', side: 'buy', size: 0.02, price: 2000, netFee: 0,
      tradeTime: new Date().toISOString() }] } });
    const importer = createImporter({ adapter,
      injectBody: async () => { assert.fail('must not create duplicate inventory'); },
      extendBody: async (_bodyId, totals) => {
        assert.equal(totals.assetQty, 0.02);
        return { success: true, bodyId: 'existing-body', alreadyApplied: true };
      } });
    const result = await importer.importBuy({ buyOrderId: 'terminal' });
    assert.equal(result.success, true);
    assert.equal(fillLedger.getRecordedSizeForOrder('terminal'), 0.02);
    assert.equal(fillLedger.getFillsForOrder('terminal').length, 1);
    assert.equal(fillLedger.getFillsForOrder('terminal')[0].bodyId, 'existing-body');
  });

  it('extends an existing body by only the quantity beyond terminal coverage (#835)', async () => {
    fillLedger.ingestFill({ tradeId: 'synthetic-terminal-0.02', orderId: 'terminal',
      side: 'buy', size: 0.02, price: 2000, fee: 0.04, netFee: 0.04,
      syntheticCoverage: { orderId: 'terminal', cumulativeQuantity: 0.02,
        cumulativeQuote: 40, cumulativeFees: 0.04 } });
    fillLedger.annotateFillsByOrderId('terminal', { bodyId: 'existing-body', isBodyOwned: true });
    fillLedger.persist();

    const body = { assetQty: 0.02, costBasis: 40.04 };
    const extendCalls = [];
    const adapter = createFakeAdapter({ fillsByOrder: { terminal: [{
      tradeId: 'real-terminal-0.03', orderId: 'terminal', side: 'buy',
      size: 0.03, price: 2000, commission: 0.06, totalCommission: 0.06,
      netFee: 0.06, tradeTime: new Date().toISOString(),
    }] } });
    const importer = createImporter({ adapter,
      injectBody: async () => { assert.fail('must extend the existing body, not inject another'); },
      extendBody: async (bodyId, totals, buyOrderId) => {
        extendCalls.push({ bodyId, totals, buyOrderId });
        body.assetQty = totals.assetQty;
        body.costBasis = totals.costBasis;
        return { success: true, bodyId, tier: 'test' };
      } });

    const first = await importer.importBuy({ buyOrderId: 'terminal' });
    assert.equal(first.success, true);
    assert.equal(first.extended, true);
    assert.equal(body.assetQty, 0.03);
    assert.ok(Math.abs(body.costBasis - 60.06) < 1e-8);
    assert.equal(extendCalls.length, 1);
    assert.equal(extendCalls[0].totals.assetQty, 0.03);
    assert.ok(Math.abs(extendCalls[0].totals.costBasis - 60.06) < 1e-8);
    assert.equal(fillLedger.getRecordedSizeForOrder('terminal'), 0.03);
    const rows = fillLedger.getFillsForOrder('terminal');
    assert.equal(rows.find(row => row.tradeId.startsWith('synthetic-')).size, 0.02);
    assert.equal(rows.find(row => row.tradeId === 'real-terminal-0.03').size, 0.01);

    const retry = await importer.importBuy({ buyOrderId: 'terminal' });
    assert.equal(retry.success, true);
    assert.equal(body.assetQty, 0.03);
    assert.equal(extendCalls.length, 1, 'a retry must not extend or book the tranche twice');
  });

  it('rejects an invalid later row up front, leaving synthetic coverage intact for a clean retry (#834/#875)', async () => {
    fillLedger.ingestFill({ tradeId: 'synthetic-terminal-0.02', orderId: 'terminal',
      side: 'buy', size: 0.02, price: 2000, netFee: 0 });
    fillLedger.annotateFillsByOrderId('terminal', { bodyId: 'existing-body', isBodyOwned: true });
    fillLedger.persist();
    const adapter = createFakeAdapter({ fillsByOrder: { terminal: [
      { tradeId: 'real-first', side: 'buy', size: 0.01, price: 2000, netFee: 0 },
      { tradeId: 'invalid-real', side: 'buy', size: 0, price: 2100, netFee: 0 },
    ] } });
    const importer = createImporter({ adapter,
      injectBody: async () => { assert.fail('failed import must not create a body'); },
      extendBody: async () => { assert.fail('failed import must not grow a body'); } });
    const refused = await importer.importBuy({ buyOrderId: 'terminal' });
    assert.equal(refused.success, false);
    assert.match(refused.error, /size/);
    // Validation runs before ANY row is ingested, so the first valid row is not
    // half-applied: coverage is untouched, in memory and on disk.
    const { createFillLedger } = require('../src/ledger/fill-ledger');
    const restored = createFillLedger(EXCHANGE, 'BTC-USDC', PAIR);
    assert.deepEqual(restored.getAllFills(), fillLedger.getAllFills());
    assert.deepEqual(restored.getFillsForOrder('terminal').map(row => row.tradeId),
      ['synthetic-terminal-0.02']);
    assert.equal(readManualTradesFile(), null);

    // Finish history after restart. The first real ID dedups and the remaining
    // equivalent row completes replacement without a second inventory claim.
    adapter.getOrderFills = async () => [
      { tradeId: 'real-first', side: 'buy', size: 0.01, price: 2000, netFee: 0 },
      { tradeId: 'real-second', side: 'buy', size: 0.01, price: 2000, netFee: 0 },
    ];
    const retried = await createImporter({ adapter, fillLedger: restored,
      injectBody: async () => { assert.fail('retry must preserve existing body'); },
      extendBody: async (_bodyId, totals) => {
        assert.equal(totals.assetQty, 0.02);
        return { success: true, bodyId: 'existing-body', alreadyApplied: true };
      } })
      .importBuy({ buyOrderId: 'terminal' });
    assert.equal(retried.success, true);
    assert.equal(restored.getRecordedSizeForOrder('terminal'), 0.02);
    assert.equal(restored.getFillsForOrder('terminal').length, 2);
  });

  describe('importSell', () => {
    const sellFills = [
      makeFill({ tradeId: 'sell-fill-1', side: 'sell', price: 100000, size: 0.002 }),
      makeFill({ tradeId: 'sell-fill-2', side: 'sell', price: 101000, size: 0.001 }),
    ];

    it('rejects a non-numeric recoveryBuyPrice without touching the ledger or the store', async () => {
      const adapter = createFakeAdapter({ fillsByOrder: { 'sell-1': sellFills } });
      const result = await createImporter({ adapter }).importSell({
        sellOrderId: 'sell-1',
        recoveryBuyPrice: 'abc',
      });

      assert.equal(result.success, false);
      assert.equal(result.error, 'Invalid recoveryBuyPrice');
      // The pre-extraction bug: fills were ingested and persisted before the
      // price was parsed, so a rejected request still mutated live state.
      assert.equal(fillLedger.getFillCount(), 0);
      assert.equal(readManualTradesFile(), null);
      assert.deepEqual(adapter.calls.placeLimitBuy, []);
      // Nothing was fetched either — validation short-circuits first.
      assert.deepEqual(adapter.calls.getOrderFills, []);
    });

    it('rejects a non-positive recoveryBuyPrice without touching the ledger', async () => {
      const adapter = createFakeAdapter({ fillsByOrder: { 'sell-1': sellFills } });
      const result = await createImporter({ adapter }).importSell({
        sellOrderId: 'sell-1',
        recoveryBuyPrice: '-5',
      });

      assert.equal(result.success, false);
      assert.equal(result.error, 'Invalid recoveryBuyPrice');
      assert.equal(fillLedger.getFillCount(), 0);
      assert.equal(readManualTradesFile(), null);
    });

    it('requires a sellOrderId', async () => {
      const adapter = createFakeAdapter();
      const result = await createImporter({ adapter }).importSell({});
      assert.deepEqual(result, { success: false, error: 'sellOrderId is required' });
      assert.equal(fillLedger.getFillCount(), 0);
    });

    it('ingests sell fills and places a recovery buy sized to the total sold', async () => {
      const adapter = createFakeAdapter({ fillsByOrder: { 'sell-1': sellFills } });
      const result = await createImporter({ adapter }).importSell({
        sellOrderId: 'sell-1',
        recoveryBuyPrice: '95000',
        note: 'rebalance',
      });

      assert.equal(result.success, true);
      assert.equal(fillLedger.getFillCount(), 2);
      // Reconciliation fills must not be stamped with the live cycle (#108).
      for (const fill of fillLedger.getAllFills()) {
        assert.equal(fill.cycleId, null);
        assert.equal(fill.orderId, 'sell-1');
        assert.equal(fill.side, 'sell');
      }

      assert.equal(adapter.calls.placeLimitBuy.length, 1);
      const placed = adapter.calls.placeLimitBuy[0];
      assert.equal(placed.productId, 'BTC-USDC');
      assert.equal(placed.size, 0.003); // 0.002 + 0.001 — recover exactly what was sold
      assert.equal(placed.price, 95000);
      // Sent with the deterministic client id of the durable intent (#1058).
      assert.deepEqual(placed.options, { postOnly: false, clientOrderId: recoveryClientOrderId(result.trade.id, 1) });

      const trade = result.trade;
      assert.equal(trade.status, STATUS.BUY_PENDING);
      assert.equal(trade.buyOrderId, 'recovery-1');
      assert.equal(trade.recoveryIntent, null, 'the accepted order replaces its intent in the same write');
      assert.equal(trade.sellSize, 0.003);
      assert.equal(trade.note, 'rebalance');
      // Volume-weighted, not a plain mean of 100000/101000.
      assert.ok(Math.abs(trade.sellPrice - (100000 * 0.002 + 101000 * 0.001) / 0.003) < 1e-9);
    });

    it('links an existing buy order instead of placing one', async () => {
      const adapter = createFakeAdapter({ fillsByOrder: { 'sell-1': sellFills } });
      const result = await createImporter({ adapter }).importSell({
        sellOrderId: ' sell-1 ',
        existingBuyOrderId: ' already-placed-9 ',
      });

      assert.equal(result.success, true);
      assert.deepEqual(adapter.calls.placeLimitBuy, []);
      assert.equal(result.trade.status, STATUS.BUY_PENDING);
      assert.equal(result.trade.buyOrderId, 'already-placed-9');
    });

    describe('concurrent imports of the same sell (#874)', () => {
      const tick = () => new Promise((r) => setImmediate(r));

      it('submits one recovery buy for overlapping requests from separate importers', async () => {
        /** @type {PromiseWithResolvers<void>} */
        const gate = Promise.withResolvers();
        const adapter = createFakeAdapter({ fillsByOrder: { 'sell-1': sellFills } });
        const basePlace = adapter.placeLimitBuy;
        adapter.placeLimitBuy = async (...args) => { const r = await basePlace(...args); await gate.promise; return r; };
        const payload = { sellOrderId: 'sell-1', recoveryBuyPrice: '95000' };

        const p1 = createImporter({ adapter }).importSell(payload);
        while (adapter.calls.placeLimitBuy.length < 1) await tick();
        const p2 = createImporter({ adapter }).importSell(payload);
        for (let i = 0; i < 5; i++) await tick();
        assert.equal(adapter.calls.placeLimitBuy.length, 1);
        gate.resolve();
        const [r1, r2] = await Promise.all([p1, p2]);

        assert.equal(r1.success, true);
        assert.equal(r2.success, true);
        assert.equal(adapter.calls.placeLimitBuy.length, 1);
        assert.equal(r2.trade.id, r1.trade.id);
        assert.equal(r2.trade.buyOrderId, 'recovery-1');
        const saved = readManualTradesFile();
        const records = Array.isArray(saved.trades) ? saved.trades : Object.values(saved.trades);
        assert.equal(records.length, 1);
        assert.equal(records[0].buyOrderId, 'recovery-1');
      });

      it('rejects an overlapping existing-buy link that conflicts with the committed buy', async () => {
        /** @type {PromiseWithResolvers<void>} */
        const gate = Promise.withResolvers();
        const adapter = createFakeAdapter({ fillsByOrder: { 'sell-1': sellFills } });
        const basePlace = adapter.placeLimitBuy;
        adapter.placeLimitBuy = async (...args) => { const r = await basePlace(...args); await gate.promise; return r; };

        const p1 = createImporter({ adapter }).importSell({ sellOrderId: 'sell-1', recoveryBuyPrice: '95000' });
        while (adapter.calls.placeLimitBuy.length < 1) await tick();
        const p2 = createImporter({ adapter }).importSell({ sellOrderId: 'sell-1', existingBuyOrderId: 'other-buy' });
        gate.resolve();
        const [r1, r2] = await Promise.all([p1, p2]);

        assert.equal(r1.success, true);
        assert.equal(r2.success, false);
        assert.match(r2.error, /already associated with buy order recovery-1/);
        assert.equal(store.getAll()[0].buyOrderId, 'recovery-1');
      });

      it('does not block different sells and releases the lock after a rejection', async () => {
        /** @type {PromiseWithResolvers<void>} */
        const gate = Promise.withResolvers();
        const otherFills = [makeFill({ tradeId: 'o-1', side: 'sell', size: 0.001, price: 100000 })];
        const adapter = createFakeAdapter({ fillsByOrder: { 'sell-1': sellFills, 'sell-2': otherFills } });
        const basePlace = adapter.placeLimitBuy;
        let first = true;
        adapter.placeLimitBuy = async (...args) => {
          if (first) { first = false; await gate.promise; return { success: false, errorMessage: 'rejected' }; }
          return basePlace(...args);
        };

        const p1 = createImporter({ adapter }).importSell({ sellOrderId: 'sell-1', recoveryBuyPrice: '95000' });
        while (first) await tick();
        const other = await createImporter({ adapter }).importSell({ sellOrderId: 'sell-2', recoveryBuyPrice: '95000' });
        assert.equal(other.success, true);

        const p3 = createImporter({ adapter }).importSell({ sellOrderId: 'sell-1', recoveryBuyPrice: '95000' });
        gate.resolve();
        const r1 = await p1;
        const r3 = await p3;
        assert.equal(r1.success, false);
        assert.equal(r3.success, true);
        assert.ok(r3.trade.buyOrderId);
      });
    });

    it('places exactly one recovery buy across a duplicate retry of the same sell', async () => {
      const adapter = createFakeAdapter({ fillsByOrder: { 'sell-1': sellFills } });
      const importer = createImporter({ adapter });
      const payload = { sellOrderId: 'sell-1', recoveryBuyPrice: '95000' };

      const first = await importer.importSell(payload);
      const second = await importer.importSell(payload);

      assert.equal(first.success, true);
      assert.equal(second.success, true);
      // Store idempotency alone does not stop the second placement — the
      // importer must see the existing buyOrderId and skip the order.
      assert.equal(adapter.calls.placeLimitBuy.length, 1);
      assert.equal(store.getAll().length, 1);
      assert.equal(second.trade.id, first.trade.id);
      assert.equal(second.trade.buyOrderId, first.trade.buyOrderId);
      // Fill ledger is idempotent by tradeId, so the retry adds no rows.
      assert.equal(fillLedger.getFillCount(), 2);
    });

    it('reports a rejected recovery buy without inventing an order id', async () => {
      const adapter = createFakeAdapter({
        fillsByOrder: { 'sell-1': sellFills },
        placeResult: { success: false, errorMessage: 'INSUFFICIENT_FUNDS' },
      });
      const result = await createImporter({ adapter }).importSell({
        sellOrderId: 'sell-1',
        recoveryBuyPrice: '95000',
      });

      assert.equal(result.success, false);
      assert.match(result.error, /INSUFFICIENT_FUNDS/);
      assert.equal(store.getAll()[0].buyOrderId, null);
      assert.equal(store.getAll()[0].status, STATUS.SELL_RECORDED);
      assert.equal(store.getAll()[0].recoveryIntent, null, 'a clean rejection releases the intent');
    });

    describe('durable recovery-buy intent (#1058)', () => {
      const payload = { sellOrderId: 'sell-1', recoveryBuyPrice: '95000' };

      /**
       * Adapter whose placements land on a fake exchange book keyed by client
       * order id, so findOrderByClientOrderId sees exactly what was accepted.
       */
      const createExchange = (opts = {}) => {
        const adapter = createFakeAdapter({ fillsByOrder: { 'sell-1': sellFills }, ...opts });
        const book = new Map();
        const basePlace = adapter.placeLimitBuy;
        adapter.placeLimitBuy = async (...args) => {
          const result = await basePlace(...args);
          if (result?.success) book.set(args[3].clientOrderId, { orderId: result.orderId, status: 'OPEN', filledSize: 0 });
          return result;
        };
        adapter.lookups = [];
        adapter.findOrderByClientOrderId = async (clientOrderId, productId) => {
          adapter.lookups.push({ clientOrderId, productId });
          return book.get(clientOrderId) || null;
        };
        return { adapter, book };
      };

      /** A fresh store loaded from disk — what the engine sees after a restart. */
      const reloadStore = () => {
        const { createManualTradeStore } = require('../src/ledger/manual-trade-store');
        const reloaded = createManualTradeStore(EXCHANGE, PAIR);
        reloaded.load();
        return reloaded;
      };

      /** Accept the order on the exchange, then die before the store records it. */
      const crashAfterAcceptance = async (adapter) => {
        const recordRecoveryBuy = store.recordRecoveryBuy;
        store.recordRecoveryBuy = () => { throw new Error('simulated crash'); };
        await assert.rejects(() => createImporter({ adapter }).importSell(payload), /simulated crash/);
        store.recordRecoveryBuy = recordRecoveryBuy;
        assert.equal(adapter.calls.placeLimitBuy.length, 1);
        store = reloadStore();
        const trade = store.getAll()[0];
        assert.equal(trade.status, STATUS.SELL_RECORDED, 'the restart sees no recorded buy');
        assert.equal(trade.buyOrderId, null);
        assert.equal(trade.recoveryIntent.clientOrderId, recoveryClientOrderId(trade.id, 1));
        assert.equal(trade.recoveryIntent.size, 0.003);
        assert.equal(trade.recoveryIntent.price, 95000);
        return trade;
      };

      it('never re-places after a crash between acceptance and record: a retried import adopts the order', async () => {
        const { adapter } = createExchange();
        const { clientOrderId } = (await crashAfterAcceptance(adapter)).recoveryIntent;

        const retry = await createImporter({ adapter }).importSell(payload);
        assert.equal(retry.success, true);
        assert.equal(adapter.calls.placeLimitBuy.length, 1, 'no second live buy');
        assert.deepEqual(adapter.lookups, [{ clientOrderId, productId: 'BTC-USDC' }]);
        assert.equal(retry.trade.buyOrderId, 'recovery-1');
        assert.equal(retry.trade.status, STATUS.BUY_PENDING);
        assert.equal(retry.trade.buySize, 0.003);
        assert.equal(retry.trade.recoveryIntent, null);

        const again = await createImporter({ adapter }).importSell(payload);
        assert.equal(again.success, true);
        assert.equal(adapter.calls.placeLimitBuy.length, 1);
        assert.equal(reloadStore().getAll()[0].buyOrderId, 'recovery-1');
      });

      it('adopts a crashed placement on the restart sweep, before any retry', async () => {
        const { adapter } = createExchange();
        await crashAfterAcceptance(adapter);

        const swept = await createImporter({ adapter }).recoverPendingRecoveryIntents();
        assert.equal(swept.length, 1);
        assert.equal(swept[0].adopted, true);
        assert.equal(swept[0].orderId, 'recovery-1');
        const trade = reloadStore().getAll()[0];
        assert.equal(trade.status, STATUS.BUY_PENDING);
        assert.equal(trade.buyOrderId, 'recovery-1');
        assert.equal(trade.recoveryIntent, null);

        const retry = await createImporter({ adapter }).importSell(payload);
        assert.equal(retry.success, true);
        assert.equal(adapter.calls.placeLimitBuy.length, 1);
      });

      // Join the real REST lookup to the disk-backed importer after a crash.
      // Stub only fetch: no live exchange traffic or replacement POST is allowed.
      const withCoinbaseHistory = async (page, run) => {
        const { privateKey } = crypto.generateKeyPairSync('ec', {
          namedCurve: 'prime256v1',
          privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
          publicKeyEncoding: { type: 'spki', format: 'pem' },
        });
        const keysPath = path.join(tmpDir, 'coinbase-test-keys.json');
        fs.writeFileSync(keysPath, JSON.stringify({ name: 'organizations/test/apiKeys/test-key', privateKey }));
        const originalFetch = global.fetch;
        const calls = [];
        global.fetch = fetchFixture(async (url, options) => {
          const parsed = new URL(url);
          calls.push(parsed);
          assert.equal(options.method, 'GET', 'recovery must not submit a replacement buy');
          assert.equal(parsed.pathname, '/api/v3/brokerage/orders/historical/batch');
          assert.equal(parsed.searchParams.get('product_ids'), PAIR);
          const body = page(parsed, calls);
          return { ok: true, status: 200, json: async () => body };
        });
        try {
          await run(createCoinbaseAdapter(keysPath, { sleep: async () => {} }), calls);
        } finally {
          global.fetch = originalFetch;
        }
      };

      it('cold-recovers an older accepted Coinbase order beyond 100 newer orders without losing ownership (#1731)', async () => {
        const { adapter: placedAdapter } = createExchange();
        const crashed = await crashAfterAcceptance(placedAdapter);
        const intent = crashed.recoveryIntent;
        const cursor = 'older/+?=& orders';
        await withCoinbaseHistory((url) => {
          if (!url.searchParams.has('cursor')) return {
            orders: Array.from({ length: 100 }, (_, i) => ({ client_order_id: `newer-${i}` })),
            has_next: true, cursor,
          };
          assert.equal(url.searchParams.get('cursor'), cursor);
          return { has_next: false, orders: [{
            order_id: 'recovery-1', client_order_id: intent.clientOrderId, product_id: PAIR,
            side: 'BUY', status: 'OPEN', filled_size: '0.001',
            filled_value: '95', average_filled_price: '95000', completion_percentage: '33.33',
          }] };
        }, async (adapter, calls) => {
          const swept = await createImporter({ adapter }).recoverPendingRecoveryIntents();
          assert.deepEqual(swept.map(({ adopted, orderId }) => ({ adopted, orderId })),
            [{ adopted: true, orderId: 'recovery-1' }]);
          store = reloadStore();
          const recovered = store.getById(crashed.id);
          assert.equal(recovered.status, STATUS.BUY_PENDING);
          assert.equal(recovered.buyOrderId, 'recovery-1');
          assert.equal(recovered.buyPrice, intent.price);
          assert.equal(recovered.buySize, intent.size);
          assert.equal(recovered.recoveryIntent, null, 'ownership and intent conversion survive a fresh disk load');
          assert.deepEqual(await createImporter({ adapter }).recoverPendingRecoveryIntents(), []);
          assert.equal(calls.length, 2, 'a second cold sweep does not look up or replace the adopted buy');
          assert.equal(placedAdapter.calls.placeLimitBuy.length, 1);
        });
      });

      const incompleteHistories = /** @type {const} */ ([
        ['network failure', () => { throw new Error('socket disconnected'); }],
        ['repeated cursor', () => ({ orders: [], has_next: true, cursor: 'next' })],
        ['missing cursor', () => ({ orders: [], has_next: true })],
        ['malformed page', () => ({ has_next: false })],
        ['64-page exhaustion', (_url, calls) => ({ orders: [], has_next: true, cursor: `next-${calls.length}` })],
      ]);
      for (const [name, laterPage] of incompleteHistories) {
        it(`retains a cold recovery intent through Coinbase ${name} (#1731)`, async () => {
          const { adapter: placedAdapter } = createExchange();
          const crashed = await crashAfterAcceptance(placedAdapter);
          const intent = { ...crashed.recoveryIntent };
          await withCoinbaseHistory((url, calls) => !url.searchParams.has('cursor')
            ? { orders: [], has_next: true, cursor: 'next' }
            : laterPage(url, calls), async (adapter) => {
            for (let attempt = 0; attempt < 2; attempt++) {
              const swept = await createImporter({ adapter }).recoverPendingRecoveryIntents();
              assert.equal(swept[0].blocked, true);
              assert.equal(swept[0].released, undefined);
              store = reloadStore();
              const blocked = store.getById(crashed.id);
              assert.equal(blocked.buyOrderId, null);
              assert.deepEqual(blocked.recoveryIntent, intent, 'a partial scan cannot erase durable ownership');
              assert.match(blocked.lastCheck.error, /lookup inconclusive/);
            }
            assert.equal(placedAdapter.calls.placeLimitBuy.length, 1);
          });
        });
      }

      it('adopts a thrown placement whose order actually landed instead of re-placing it', async () => {
        const { adapter, book } = createExchange();
        const basePlace = adapter.placeLimitBuy;
        adapter.placeLimitBuy = async (...args) => {
          await basePlace(...args);
          throw Object.assign(new Error('socket hang up'), { status: 'unknown', unknownOutcome: true, clientOrderId: args[3].clientOrderId });
        };

        const result = await createImporter({ adapter }).importSell(payload);
        assert.equal(result.success, true);
        assert.equal(adapter.calls.placeLimitBuy.length, 1);
        assert.equal(adapter.lookups.length, 1);
        assert.equal(result.trade.buyOrderId, 'recovery-1');
        assert.equal(result.trade.status, STATUS.BUY_PENDING);
        assert.equal(result.trade.recoveryIntent, null);
        assert.ok(book.has(recoveryClientOrderId(result.trade.id, 1)));

        const retry = await createImporter({ adapter }).importSell(payload);
        assert.equal(retry.success, true);
        assert.equal(adapter.calls.placeLimitBuy.length, 1, 'no duplicate after adoption');
      });

      it('retries a not-found lookup right after a throw before releasing it', async () => {
        const { adapter } = createExchange();
        const basePlace = adapter.placeLimitBuy;
        adapter.placeLimitBuy = async (...args) => { await basePlace(...args); throw new Error('ETIMEDOUT'); };
        // The exchange indexes the accepted order only after the first lookup.
        const baseFind = adapter.findOrderByClientOrderId;
        adapter.findOrderByClientOrderId = async (...args) => (adapter.lookups.length === 0
          ? (adapter.lookups.push({}), null)
          : baseFind(...args));

        const result = await createImporter({ adapter, recoveryLookupRetryDelaysMs: [0] }).importSell(payload);
        assert.equal(result.success, true);
        assert.equal(adapter.lookups.length, 2);
        assert.equal(result.trade.buyOrderId, 'recovery-1');
      });

      it('keeps the trade blocked with an actionable reason while the client-id lookup fails, then releases on a positive not-found', async () => {
        const { adapter } = createExchange();
        adapter.placeLimitBuy = async (productId, size, price, options) => {
          adapter.calls.placeLimitBuy.push({ productId, size, price, options });
          throw new Error('ECONNRESET');
        };
        adapter.findOrderByClientOrderId = async () => { throw new Error('503 Service Unavailable'); };

        const first = await createImporter({ adapter }).importSell(payload);
        assert.equal(first.success, false);
        assert.match(first.error, /ECONNRESET/);
        assert.match(first.error, /client order id lookup failed \(503 Service Unavailable\)/);
        assert.match(first.error, /No new buy will be placed until the exchange confirms it/);
        const blocked = reloadStore().getAll()[0];
        assert.equal(blocked.status, STATUS.SELL_RECORDED);
        assert.ok(blocked.recoveryIntent, 'the intent survives on disk');
        // The row explains why nothing was placed (shown by the Manual Trades UI).
        assert.match(blocked.lastCheck.error, /503 Service Unavailable/);
        assert.match(blocked.lastCheck.error, new RegExp(blocked.recoveryIntent.clientOrderId));

        // Neither a retried placement nor a link may proceed while unresolved.
        const retry = await createImporter({ adapter }).importSell(payload);
        assert.equal(retry.success, false);
        assert.match(retry.error, /may already be on the exchange/);
        const link = await createImporter({ adapter }).importSell({ sellOrderId: 'sell-1', existingBuyOrderId: 'manual-buy' });
        assert.equal(link.success, false);
        assert.equal(store.getAll()[0].buyOrderId, null);
        const sweep = await createImporter({ adapter }).recoverPendingRecoveryIntents();
        assert.equal(sweep[0].blocked, true);
        assert.equal(adapter.calls.placeLimitBuy.length, 1);

        // A positive not-found releases it; the next placement is a new attempt.
        adapter.findOrderByClientOrderId = async () => null;
        adapter.placeLimitBuy = async (productId, size, price, options) => {
          adapter.calls.placeLimitBuy.push({ productId, size, price, options });
          return { success: true, orderId: 'recovery-2' };
        };
        const released = await createImporter({ adapter }).importSell(payload);
        assert.equal(released.success, true);
        assert.equal(adapter.calls.placeLimitBuy.length, 2);
        assert.equal(adapter.calls.placeLimitBuy[1].options.clientOrderId, recoveryClientOrderId(released.trade.id, 2));
        assert.notEqual(adapter.calls.placeLimitBuy[1].options.clientOrderId, adapter.calls.placeLimitBuy[0].options.clientOrderId);
        assert.equal(released.trade.buyOrderId, 'recovery-2');
        assert.equal(released.trade.recoveryIntent, null);
      });

      it('releases an intent whose order the exchange holds only as cancelled with no executions', async () => {
        const { adapter, book } = createExchange();
        await crashAfterAcceptance(adapter);
        const [clientOrderId] = book.keys();
        book.set(clientOrderId, { orderId: 'recovery-1', status: 'CANCELLED', filledSize: 0 });

        const swept = await createImporter({ adapter }).recoverPendingRecoveryIntents();
        assert.equal(swept[0].released, true);
        const trade = reloadStore().getAll()[0];
        assert.equal(trade.recoveryIntent, null);
        assert.equal(trade.buyOrderId, null);
      });

      it('adopts a cancelled order that partially executed rather than over-recovering', async () => {
        const { adapter, book } = createExchange();
        await crashAfterAcceptance(adapter);
        const [clientOrderId] = book.keys();
        book.set(clientOrderId, { orderId: 'recovery-1', status: 'CANCELLED', filledSize: 0.001 });

        const retry = await createImporter({ adapter }).importSell(payload);
        assert.equal(retry.success, true);
        assert.equal(adapter.calls.placeLimitBuy.length, 1);
        assert.equal(retry.trade.buyOrderId, 'recovery-1');
      });

      it('places nothing when the intent cannot be persisted', async () => {
        const { adapter } = createExchange();
        store.recordRecoveryIntent = () => { throw new Error('ENOSPC'); };

        const result = await createImporter({ adapter }).importSell(payload);
        assert.equal(result.success, false);
        assert.match(result.error, /Failed to record recovery buy intent; nothing was placed: ENOSPC/);
        assert.deepEqual(adapter.calls.placeLimitBuy, []);
      });
    });

    it('surfaces a fill-fetch failure', async () => {
      const adapter = createFakeAdapter({ fillsByOrder: { 'sell-1': new Error('429 rate limited') } });
      const result = await createImporter({ adapter }).importSell({ sellOrderId: 'sell-1' });

      assert.equal(result.success, false);
      assert.match(result.error, /Failed to fetch sell order fills: 429 rate limited/);
      assert.equal(fillLedger.getFillCount(), 0);
    });

    it('surfaces an empty fill set', async () => {
      const adapter = createFakeAdapter({ fillsByOrder: { 'sell-1': [] } });
      const result = await createImporter({ adapter }).importSell({ sellOrderId: 'sell-1' });

      assert.equal(result.success, false);
      assert.match(result.error, /No fills found for sell order sell-1/);
      assert.equal(fillLedger.getFillCount(), 0);
    });
  });

  // -----------------------------------------------------------------------
  // importBuy — a buy another record owns is never given a body (#3650)
  // -----------------------------------------------------------------------
  describe('importBuy of a buy another manual record owns (#3650)', () => {
    const fillsByOrder = Object.fromEntries(['buy-1', 'recovery-1', 'recovery-2']
      .map((id) => [id, [makeFill({ tradeId: `${id}-fill`, side: 'buy', price: 90000, size: 0.004 })]]));
    fillsByOrder['sell-1'] = [makeFill({ tradeId: 'sell-1-fill', side: 'sell', price: 100000, size: 0.004 })];
    const orders = { 'sell-1': { status: 'FILLED', side: 'sell' } };

    const readLedgerBytes = () => fs.readFileSync(path.join(fundPaths.resolveFundDataDir(EXCHANGE, PAIR), 'fill-ledger.json'), 'utf8');

    const importPaired = async () => {
      const result = await createImporter({ adapter: createFakeAdapter({ fillsByOrder, orders }) })
        .importPair({ buyOrderId: 'buy-1', sellOrderId: 'sell-1' });
      assert.equal(result.success, true, result.error);
      return result.trade;
    };

    /** A sell-first trade whose first recovery buy was cancelled and replaced. */
    const seedReplacedRecovery = () => {
      const { id } = store.addManualSell({ sellOrderId: 'sell-1', sellPrice: 100000, sellSize: 0.004, sellQuoteAmount: 400, sellTimestamp: 1, sellFillTradeIds: ['sell-1-fill'] });
      store.recordRecoveryBuy(id, 'recovery-1', 90000, 0.004);
      store.settleRecoveryAttempt(id, { outcome: 'cancelled', exchangeStatus: 'CANCELLED', filledSize: 0, filledQuote: 0, fillTradeIds: [] });
      store.recordRecoveryBuy(id, 'recovery-2', 90000, 0.004);
      fillLedger.persist();
      return store.getById(id);
    };

    const assertRefused = async (buyOrderId, owner) => {
      const before = { ledger: readLedgerBytes(), trades: readManualTradesFile() };
      const adapter = createFakeAdapter({ fillsByOrder, orders });
      const injected = [];
      const injectBody = async (body) => { injected.push(body); return { success: true }; };

      const result = await createImporter({ adapter, injectBody }).importBuy({ buyOrderId });

      assert.equal(result.success, false);
      assert.equal(result.error, `Buy order ${buyOrderId} already belongs to manual trade ${owner.id} (${owner.tradeType}, sell sell-1); it cannot be imported as a buy`);
      assert.deepEqual(injected, []);
      assert.deepEqual(adapter.calls.getOrderFills, [], 'refused before the exchange fetch');
      assert.equal(store.getById(owner.id).bodyIntent, null);
      assert.deepEqual(readManualTradesFile(), before.trades);
      assert.equal(readLedgerBytes(), before.ledger);
    };

    it('refuses the buy of a completed paired trade', async () => {
      await assertRefused('buy-1', await importPaired());
    });

    it('refuses the current recovery buy of a sell-first trade', async () => {
      await assertRefused('recovery-2', seedReplacedRecovery());
    });

    it('refuses a superseded recovery attempt of a sell-first trade', async () => {
      await assertRefused('recovery-1', seedReplacedRecovery());
    });

    it('refuses the buy of a dismissed paired trade, whose ledger link still says it was sold', async () => {
      const trade = await importPaired();
      // DISMISSED survives only as legacy persisted state; seed it on the live record.
      store.getById(trade.id).status = STATUS.DISMISSED;
      store.persist();
      await assertRefused('buy-1', trade);
    });

    it('refuses the recovery buy of a dismissed sell-first trade', async () => {
      const trade = seedReplacedRecovery();
      trade.status = STATUS.DISMISSED;
      store.persist();
      await assertRefused('recovery-2', trade);
    });

    it('refuses a buy a recovery claimed while its fills were being fetched', async () => {
      const { id } = store.addManualSell({ sellOrderId: 'sell-1', sellPrice: 100000, sellSize: 0.004, sellQuoteAmount: 400, sellTimestamp: 1, sellFillTradeIds: ['sell-1-fill'] });
      const base = createFakeAdapter({ fillsByOrder, orders });
      // A placement resolving under the sell's lock records its buy id mid-fetch.
      const adapter = {
        ...base,
        getOrderFills: async (orderId) => {
          store.recordRecoveryBuy(id, orderId, 90000, 0.004);
          return base.getOrderFills(orderId);
        },
      };
      const result = await createImporter({ adapter }).importBuy({ buyOrderId: 'buy-1' });

      assert.equal(result.success, false);
      assert.match(result.error, /already belongs to manual trade/);
      assert.equal(fillLedger.getFillCount(), 0);
      assert.equal(store.getById(id).bodyIntent, null);
    });

    it('does not publish a body intent left on a paired trade', async () => {
      const { id } = await importPaired();
      store.recordBodyIntent(id, { id: 'body-on-sold-asset', sourceOrderIds: ['buy-1'] });
      const injected = [];
      const injectBody = async (body) => { injected.push(body); return { success: true }; };

      const results = await createImporter({ injectBody }).recoverPendingBodyIntents();

      assert.equal(results[0].success, false);
      assert.match(results[0].error, /is a paired trade, not a buy import/);
      assert.deepEqual(injected, []);
      assert.ok(!fillLedger.getFillsForOrder('buy-1')[0].bodyId);
    });
  });

  describe('importBuy of a buy the ledger already sold, with no trade record (#3655)', () => {
    const fill = (id, side, size) => [makeFill({ tradeId: `${id}-fill`, side, price: side === 'buy' ? 90000 : 100000, size })];
    const orders = { 'sell-1': { status: 'FILLED', side: 'sell' } };
    const adapterFor = (sellSize = 0.004) => createFakeAdapter({
      fillsByOrder: { 'buy-1': fill('buy-1', 'buy', 0.004), 'sell-1': fill('sell-1', 'sell', sellSize) },
      orders,
    });
    const pairIds = { buyOrderId: 'buy-1', sellOrderId: 'sell-1' };
    const ledgerFile = () => path.join(fundPaths.resolveFundDataDir(EXCHANGE, PAIR), 'fill-ledger.json');
    const readLedgerBytes = () => fs.readFileSync(ledgerFile(), 'utf8');

    /** A paired import that links the ledger, then fails to save its record. */
    const failPairedImport = async (sellSize) => {
      const addPairedTrade = store.addPairedTrade;
      const records = store.getAll().length;
      store.addPairedTrade = () => {
        store.addPairedTrade = addPairedTrade;
        throw new Error('ENOSPC');
      };
      await assert.rejects(createImporter({ adapter: adapterFor(sellSize) }).importPair(pairIds), /ENOSPC/);
      assert.equal(fillLedger.getFillsForOrder('buy-1')[0].sellOrderId, 'sell-1');
      assert.equal(store.getAll().length, records);
    };

    /** Import the buy and record what it injected. */
    const importBuy = async ({ createBody = true, adapter = adapterFor() } = {}) => {
      const injected = [];
      const injectBody = async (body) => { injected.push(body); return { success: true }; };
      const result = await createImporter({ adapter, injectBody }).importBuy({ buyOrderId: 'buy-1', createBody });
      return { result, injected };
    };

    const assertRefused = async (options) => {
      const before = { ledger: readLedgerBytes(), trades: readManualTradesFile() };
      const { result, injected } = await importBuy(options);
      assert.equal(result.success, false);
      assert.match(result.error, /already sold by sell sell-1\b.*[Rr]etry the paired import/);
      assert.doesNotMatch(result.error, /__legacy__/);
      assert.deepEqual(injected, []);
      assert.deepEqual(readManualTradesFile(), before.trades);
      assert.equal(readLedgerBytes(), before.ledger);
    };

    const seedBuyRows = (annotation) => {
      fillLedger.ingestFill({ ...fill('buy-1', 'buy', 0.004)[0], orderId: 'buy-1' }, null, { cycleId: null });
      if (annotation) fillLedger.annotateFillsByOrderId('buy-1', annotation);
      fillLedger.persist();
    };

    for (const createBody of [true, false]) {
      it(`refuses the buy after a failed paired import (createBody: ${createBody})`, async () => {
        await failPairedImport();
        await assertRefused({ createBody });
      });
    }

    it('refuses the buy after a failed size-mismatched paired import', async () => {
      await failPairedImport(0.002);
      assert.deepEqual(fillLedger.getFillsForOrder('buy-1')[0].consumedBy, { 'sell-1': 0.002 });
      await assertRefused();
    });

    it('names the sell, not the legacy seal', async () => {
      seedBuyRows({ sellOrderId: 'sell-1', consumedBy: { __legacy__: 0.004 } });
      await assertRefused();
    });

    it('refuses a sale link that appears while the fills are being fetched', async () => {
      seedBuyRows();
      const base = adapterFor();
      let linked;
      const adapter = {
        ...base,
        getOrderFills: async (orderId) => {
          fillLedger.annotateFillsByOrderId(orderId, { sellOrderId: 'sell-1' });
          fillLedger.persist();
          linked = readLedgerBytes();
          return [...await base.getOrderFills(orderId), makeFill({ orderId, productId: PAIR, tradeId: 'late-fill' })];
        },
      };
      const { result, injected } = await importBuy({ adapter });
      assert.equal(result.success, false);
      assert.match(result.error, /already sold by sell sell-1\b/);
      assert.deepEqual(injected, []);
      assert.equal(store.getAll().length, 0);
      assert.equal(readLedgerBytes(), linked);
    });

    it('fails closed when body ownership cannot be read', async () => {
      await failPairedImport();
      fs.writeFileSync(path.join(fundPaths.resolveFundDataDir(EXCHANGE, PAIR), 'regime-state.json'), '{not json');
      const before = readLedgerBytes();
      const { result, injected } = await importBuy();
      assert.equal(result.success, false);
      assert.match(result.error, /Cannot verify body ownership of buy buy-1/);
      assert.deepEqual(injected, []);
      assert.equal(store.getAll().length, 0);
      assert.equal(readLedgerBytes(), before);
    });

    it('saves the record when the same paired import is retried', async () => {
      await failPairedImport(0.002);
      const result = await createImporter({ adapter: adapterFor(0.002) }).importPair(pairIds);
      assert.equal(result.success, true, result.error);
      assert.equal(result.trade.status, STATUS.COMPLETED);
      assert.equal(readManualTradesFile().trades.length, 1);
    });

    it('does not let a dismissed buy record give a body to sold asset', async () => {
      assert.equal((await importBuy({ createBody: false })).result.success, true);
      // DISMISSED survives only as legacy persisted state; seed it on the live record.
      store.getAll()[0].status = STATUS.DISMISSED;
      store.persist();
      await failPairedImport();
      await assertRefused();
    });

    it('still retries an existing buy record whose rows carry a sale link', async () => {
      assert.equal((await importBuy({ createBody: false })).result.success, true);
      fillLedger.annotateFillsByOrderId('buy-1', { sellOrderId: 'sell-1' });
      fillLedger.persist();
      const { result, injected } = await importBuy();
      assert.equal(result.success, true, result.error);
      assert.equal(injected.length, 1);
    });

    it('still imports the record of a body-owned buy that was sold and closed', async () => {
      seedBuyRows({ bodyId: 'closed-body', isBodyOwned: true, sellOrderId: 'tp-1', consumedBy: { 'tp-1': 0.004 } });
      fillLedger.ingestFill({ ...fill('tp-1', 'sell', 0.004)[0], orderId: 'tp-1' }, null, { cycleId: null });
      fillLedger.annotateFillsByOrderId('tp-1', { bodyId: 'closed-body', bodyPnl: 40 });
      fillLedger.persist();
      const { result, injected } = await importBuy();
      assert.equal(result.success, true, result.error);
      assert.equal(result.alreadyImported, true);
      assert.deepEqual(injected, []);
    });
  });

  // -----------------------------------------------------------------------
  // importPair — fetch both legs before ingesting either
  // -----------------------------------------------------------------------
  describe('importPair', () => {
    const buyFills = [makeFill({ tradeId: 'pair-buy-1', side: 'buy', price: 90000, size: 0.004 })];
    const sellFills = [makeFill({ tradeId: 'pair-sell-1', side: 'sell', price: 100000, size: 0.004 })];

    for (const [exchange, productId, venueProduct, quote] of [
      ['gemini', 'BTC-USD', 'btcusd', 'USD'],
      ['gemini', 'BTC-USDC', 'btcusd', 'USD'],
      ['cryptocom', 'BTC_USDT', 'BTC_USDT', 'USDT'],
      ['coinbase', 'BTC-USDC', 'BTC-USDC', 'USDC'],
    ]) {
      it(`records reported fee assets and defaults missing ones to the ${exchange} ${productId} quote`, async () => {
        const adapter = createFakeAdapter({ fillsByOrder: {
          'buy-1': [{ ...buyFills[0], productId: venueProduct }],
          'sell-1': [{ ...sellFills[0], productId: venueProduct, commissionAsset: 'BTC' }],
        } });
        const result = await createImporter({ exchange, fundConfig: { productId }, adapter })
          .importPair({ buyOrderId: 'buy-1', sellOrderId: 'sell-1' });

        assert.equal(result.success, true, result.error);
        assert.equal(fillLedger.getFillsForOrder('buy-1')[0].feeAsset, quote);
        assert.equal(fillLedger.getFillsForOrder('sell-1')[0].feeAsset, 'BTC');
      });
    }

    it('leaves zero buy rows in the ledger when the sell fetch fails', async () => {
      const adapter = createFakeAdapter({
        fillsByOrder: { 'buy-1': buyFills, 'sell-1': new Error('gateway timeout') },
      });
      const result = await createImporter({ adapter }).importPair({
        buyOrderId: 'buy-1',
        sellOrderId: 'sell-1',
      });

      assert.equal(result.success, false);
      assert.match(result.error, /Failed to fetch sell order fills: gateway timeout/);
      // The original ordering ingested buys first, leaving rows with no
      // sellOrderId — AGENTS.md counts those toward heldOpenAssetQty,
      // permanently inflating the open-position quantity position coverage sees.
      assert.equal(fillLedger.getFillCount(), 0);
      assert.deepEqual(fillLedger.getFillsForOrder('buy-1'), []);
      assert.equal(store.getAll().length, 0);
    });

    it('leaves zero buy rows in the ledger when the sell order has no fills', async () => {
      const adapter = createFakeAdapter({ fillsByOrder: { 'buy-1': buyFills, 'sell-1': [] } });
      const result = await createImporter({ adapter }).importPair({
        buyOrderId: 'buy-1',
        sellOrderId: 'sell-1',
      });

      assert.equal(result.success, false);
      assert.match(result.error, /No fills found for sell order sell-1/);
      assert.equal(fillLedger.getFillCount(), 0);
    });

    it('pairs every buy row to the sell order and dismisses both orders', async () => {
      const adapter = createFakeAdapter({
        fillsByOrder: {
          'buy-1': [
            makeFill({ tradeId: 'pair-buy-a', side: 'buy', price: 90000, size: 0.002 }),
            makeFill({ tradeId: 'pair-buy-b', side: 'buy', price: 91000, size: 0.002 }),
          ],
          'sell-1': sellFills,
        },
      });
      const result = await createImporter({ adapter }).importPair({
        buyOrderId: 'buy-1',
        sellOrderId: 'sell-1',
        note: 'closed by hand',
      });

      assert.equal(result.success, true);
      assert.equal(fillLedger.getFillCount(), 3);

      const buyRows = fillLedger.getFillsForOrder('buy-1');
      assert.equal(buyRows.length, 2);
      // No buy row may remain unpaired — an absent sellOrderId reads as an
      // open position in heldOpenAssetQty.
      for (const row of buyRows) {
        assert.equal(row.sellOrderId, 'sell-1');
        assert.equal(row.cycleId, null);
      }
      // The sell leg itself is never annotated with a sellOrderId.
      assert.equal(fillLedger.getFillsForOrder('sell-1')[0].sellOrderId, undefined);

      const trade = result.trade;
      assert.equal(trade.status, STATUS.COMPLETED);
      assert.equal(trade.tradeType, 'paired');
      assert.equal(trade.buySize, 0.004);
      assert.equal(trade.sellSize, 0.004);
      assert.equal(trade.note, 'closed by hand');

      assert.ok(store.isFillDismissed('buy-1'));
      assert.ok(store.isFillDismissed('sell-1'));
      assert.deepEqual(
        readManualTradesFile().dismissedFillOrderIds.sort(),
        ['buy-1', 'sell-1'],
      );
    });

    it('requires both order ids', async () => {
      const adapter = createFakeAdapter();
      const result = await createImporter({ adapter }).importPair({ buyOrderId: 'buy-1' });
      assert.deepEqual(result, { success: false, error: 'Both buyOrderId and sellOrderId are required' });
      assert.deepEqual(adapter.calls.getOrderFills, []);
    });

    // Issue #691: store.addPairedTrade had no idempotency check, so a retried
    // importPair (e.g. operator double-clicks after a slow IPC response)
    // created a second paired-trade record for the same (buyOrderId,
    // sellOrderId) fills.
    it('is idempotent on a retried import of the same buy/sell pair', async () => {
      const adapter = createFakeAdapter({
        fillsByOrder: { 'buy-1': buyFills, 'sell-1': sellFills },
      });
      const importer = createImporter({ adapter });

      const first = await importer.importPair({ buyOrderId: 'buy-1', sellOrderId: 'sell-1' });
      const second = await importer.importPair({ buyOrderId: 'buy-1', sellOrderId: 'sell-1' });

      assert.equal(first.success, true);
      assert.equal(second.success, true);
      assert.equal(second.trade.id, first.trade.id);
      assert.equal(store.getAll().length, 1, 'only one paired trade must exist across the retry');
    });

    // Issue #3088: a buy larger than its sell must keep the unsold remainder
    // held open, not book it as zero-cost reserves, unless the operator asks.
    describe('size-mismatched pair (#3088)', () => {
      const { pairCycleFills } = require('../shared/cycle-pairing.mjs');
      const mismatchAdapter = () => createFakeAdapter({ fillsByOrder: {
        'buy-1': [makeFill({ tradeId: 'mm-buy', side: 'buy', price: 100000, size: 1 })],
        'sell-1': [makeFill({ tradeId: 'mm-sell', side: 'sell', price: 102000, size: 0.5 })],
      } });
      // Fees are 0.1 per fill: 0.5 × 102000 − 0.1 − (100000 + 0.1) × 0.5.
      const SOLD_PNL = 999.85;

      it('holds the unsold remainder open by default', async () => {
        const result = await createImporter({ adapter: mismatchAdapter() }).importPair({ buyOrderId: 'buy-1', sellOrderId: 'sell-1' });
        assert.equal(result.success, true, result.error);

        for (const row of fillLedger.getFillsForOrder('buy-1')) {
          assert.equal(row.sellOrderId, 'sell-1');
          assert.deepEqual(row.consumedBy, { 'sell-1': 0.5 });
        }
        const realized = fillLedger.getDerivedRealizedPnL();
        assert.equal(realized.realizedAssetPnL, 0);
        assert.equal(realized.heldOpenAssetQty, 0.5);
        assert.equal(realized.realizedPnL, SOLD_PNL);
      });

      it('publishes consumedBy in the same write that first stamps sellOrderId (#3623)', async () => {
        // Capture the file at the first write that links the sell. Without
        // consumedBy in that write, a crash between the two writes would
        // reload the buy as fully closed.
        const ledgerFile = path.join(fundPaths.resolveFundDataDir(EXCHANGE, PAIR), 'fill-ledger.json');
        const realRename = fs.renameSync;
        /** @type {Array<Array<Object>>} */
        const linkedWrites = [];
        fs.renameSync = (from, to) => {
          if (to === ledgerFile && linkedWrites.length === 0) {
            const rows = JSON.parse(fs.readFileSync(from, 'utf8'));
            if (rows.some((row) => row.sellOrderId)) linkedWrites.push(rows);
          }
          return realRename(from, to);
        };
        const writesBefore = fillLedger._test.getWriteCount();
        let result;
        try {
          result = await createImporter({ adapter: mismatchAdapter() }).importPair({ buyOrderId: 'buy-1', sellOrderId: 'sell-1' });
        } finally {
          fs.renameSync = realRename;
        }
        assert.equal(result.success, true, result.error);

        assert.equal(linkedWrites.length, 1, 'the sell link must reach disk exactly once');
        const buyRows = linkedWrites[0].filter((row) => row.side === 'buy');
        assert.ok(buyRows.length > 0);
        for (const row of buyRows) {
          assert.equal(row.sellOrderId, 'sell-1');
          assert.deepEqual(row.consumedBy, { 'sell-1': 0.5 });
        }
        assert.equal(fillLedger._test.getWriteCount() - writesBefore, 1, 'a size-mismatched pair writes fill-ledger.json once');
      });

      it('books the remainder as reserves when the operator chooses it', async () => {
        const result = await createImporter({ adapter: mismatchAdapter() })
          .importPair({ buyOrderId: 'buy-1', sellOrderId: 'sell-1', remainderAsReserves: true });
        assert.equal(result.success, true, result.error);

        for (const row of fillLedger.getFillsForOrder('buy-1')) assert.equal(row.consumedBy, undefined);
        const realized = fillLedger.getDerivedRealizedPnL();
        assert.equal(realized.realizedAssetPnL, 0.5);
        assert.equal(realized.heldOpenAssetQty, 0);
        // Reserves are zero-cost, so the sale pays back the whole buy:
        // 0.5 × 102000 − 0.1 − (100000 + 0.1).
        assert.equal(realized.realizedPnL, -49000.2);
      });

      it('records the matched quantity for a sell larger than its buy, whatever the reserves flag', async () => {
        const adapter = createFakeAdapter({ fillsByOrder: {
          'buy-1': [makeFill({ tradeId: 'small-buy', side: 'buy', price: 100000, size: 0.5 })],
          'sell-1': [makeFill({ tradeId: 'big-sell', side: 'sell', price: 102000, size: 1 })],
        } });
        const result = await createImporter({ adapter })
          .importPair({ buyOrderId: 'buy-1', sellOrderId: 'sell-1', remainderAsReserves: true });
        assert.equal(result.success, true, result.error);

        for (const row of fillLedger.getFillsForOrder('buy-1')) assert.deepEqual(row.consumedBy, { 'sell-1': 0.5 });
        const realized = fillLedger.getDerivedRealizedPnL();
        assert.equal(realized.realizedAssetPnL, 0);
        assert.equal(realized.heldOpenAssetQty, 0);
        assert.equal(realized.unpairedSellQty, 0.5);
      });

      it('rejects a non-boolean remainderAsReserves before fetching', async () => {
        const adapter = mismatchAdapter();
        const result = await createImporter({ adapter })
          .importPair({ buyOrderId: 'buy-1', sellOrderId: 'sell-1', remainderAsReserves: 'yes' });
        assert.deepEqual(result, { success: false, error: 'remainderAsReserves must be a boolean' });
        assert.deepEqual(adapter.calls.getOrderFills, []);
      });

      it('leaves an equal-size pair as a plain sell link', async () => {
        const adapter = createFakeAdapter({ fillsByOrder: { 'buy-1': buyFills, 'sell-1': sellFills } });
        assert.equal((await createImporter({ adapter }).importPair({ buyOrderId: 'buy-1', sellOrderId: 'sell-1' })).success, true);

        for (const row of fillLedger.getFillsForOrder('buy-1')) {
          assert.equal(row.sellOrderId, 'sell-1');
          assert.equal(row.consumedBy, undefined);
        }
        const realized = fillLedger.getDerivedRealizedPnL();
        assert.equal(realized.realizedAssetPnL, 0);
        assert.equal(realized.heldOpenAssetQty, 0);
      });

      it('reports the tracked P&L Filled Orders shows for the same sell', async () => {
        // Odd sizes and fees allocate a fractional-cent cost to the sale.
        const adapter = createFakeAdapter({ fillsByOrder: {
          'buy-1': [makeFill({ tradeId: 'odd-buy', side: 'buy', price: 100000.37, size: 0.7, commission: 0.333, totalCommission: 0.333 })],
          'sell-1': [makeFill({ tradeId: 'odd-sell', side: 'sell', price: 101234.57, size: 0.3, commission: 0.177, totalCommission: 0.177 })],
        } });
        assert.equal((await createImporter({ adapter }).importPair({ buyOrderId: 'buy-1', sellOrderId: 'sell-1' })).success, true);

        const filledOrdersPnl = pairCycleFills(fillLedger.getAllFills(), 'BTC').sells.get('sell-1').pnl;
        const tracked = fillLedger.getSellRealizedPnL(['sell-1', 'missing-sell']);
        assert.notEqual(Math.round(filledOrdersPnl * 100) / 100, filledOrdersPnl, 'fixture must exercise a fractional cent');
        assert.equal(tracked.get('sell-1'), filledOrdersPnl);
        assert.equal(tracked.has('missing-sell'), false);
      });
    });

    // Issue #726: addPairedTrade's (buyOrderId, sellOrderId) dedup matched
    // ANY existing record, including one importSell's sell-first recovery
    // flow left at BUY_PENDING while waiting on the recovery buy to fill. An
    // operator who later imports the same pair directly via importPair (which
    // already fetches and links both legs' fills) got that stale BUY_PENDING
    // record handed back unchanged — permanently stuck pending despite
    // nothing left to do. It must be promoted to completed instead.
    it('promotes an existing BUY_PENDING recovery trade to completed instead of leaving it stuck', async () => {
      const recoveryBuyFills = [makeFill({ tradeId: 'recovery-buy-1', side: 'buy', price: 91000, size: 0.004 })];
      const adapter = createFakeAdapter({
        fillsByOrder: { 'sell-1': sellFills, 'recovery-1': recoveryBuyFills },
      });
      const importer = createImporter({ adapter });

      // Sell-first recovery flow: places a recovery buy, trade sits at BUY_PENDING.
      const sellResult = await importer.importSell({ sellOrderId: 'sell-1', recoveryBuyPrice: '91000' });
      assert.equal(sellResult.success, true);
      assert.equal(sellResult.trade.status, STATUS.BUY_PENDING);
      const recoveryBuyOrderId = sellResult.trade.buyOrderId;
      assert.equal(store.getAll().length, 1);

      // Operator later imports the SAME pair directly via importPair (e.g.
      // from the unaccounted-fills view) instead of waiting on checkPendingBuy.
      const pairResult = await importer.importPair({ buyOrderId: recoveryBuyOrderId, sellOrderId: 'sell-1' });

      assert.equal(pairResult.success, true);
      // The SAME record is promoted in place, not a second one created.
      assert.equal(store.getAll().length, 1);
      assert.equal(pairResult.trade.id, sellResult.trade.id);
      assert.equal(pairResult.trade.status, STATUS.COMPLETED);
      assert.equal(pairResult.trade.tradeType, 'paired');
      assert.equal(pairResult.trade.buySize, 0.004);
      assert.equal(pairResult.trade.buyOrderId, recoveryBuyOrderId);
      assert.equal(pairResult.trade.sellOrderId, 'sell-1');
    });

    // Issue #726 codex review follow-up: the promotion above must not
    // resurrect a record the operator explicitly dismissed. Dedup should
    // treat DISMISSED the same as COMPLETED — a terminal state, not a
    // pending one to promote.
    it('does not resurrect a DISMISSED recovery trade back to completed', async () => {
      const recoveryBuyFills = [makeFill({ tradeId: 'recovery-buy-2', side: 'buy', price: 91000, size: 0.004 })];
      const adapter = createFakeAdapter({
        fillsByOrder: { 'sell-1': sellFills, 'recovery-1': recoveryBuyFills },
      });
      const importer = createImporter({ adapter });

      const sellResult = await importer.importSell({ sellOrderId: 'sell-1', recoveryBuyPrice: '91000' });
      const recoveryBuyOrderId = sellResult.trade.buyOrderId;
      // DISMISSED survives only as legacy persisted state; seed it on the live record.
      store.getById(sellResult.trade.id).status = STATUS.DISMISSED;
      assert.equal(store.getById(sellResult.trade.id).status, STATUS.DISMISSED);

      const pairResult = await importer.importPair({ buyOrderId: recoveryBuyOrderId, sellOrderId: 'sell-1' });

      assert.equal(pairResult.success, true);
      assert.equal(store.getAll().length, 1, 'no second record was created');
      assert.equal(pairResult.trade.id, sellResult.trade.id);
      assert.equal(pairResult.trade.status, STATUS.DISMISSED, 'a dismissed trade must stay dismissed, not be promoted to completed');
    });

    // Issue #1802: a paired import claims both whole orders. A changed
    // counterpart used to succeed, re-link the buy's ledger rows to the new
    // sell and add a second completed record sharing an order.
    describe('whole-order ownership (#1802)', () => {
      const legs = {
        'buy-1': [makeFill({ tradeId: 'own-buy-1', side: 'buy', price: 90000, size: 0.004 })],
        'buy-2': [makeFill({ tradeId: 'own-buy-2', side: 'buy', price: 91000, size: 0.004 })],
        'sell-1': [makeFill({ tradeId: 'own-sell-1', side: 'sell', price: 100000, size: 0.004 })],
        'sell-2': [makeFill({ tradeId: 'own-sell-2', side: 'sell', price: 101000, size: 0.004 })],
      };
      const sellOrder = { status: 'FILLED', side: 'sell' };
      const orders = { 'sell-1': sellOrder, 'sell-2': sellOrder };

      /** Durable snapshot: what a restart would read back. */
      const durable = () => ({
        trades: readManualTradesFile()?.trades || [],
        dismissed: readManualTradesFile()?.dismissedFillOrderIds || [],
        ledger: JSON.parse(JSON.stringify(fillLedger.getAllFills())),
      });

      it('rejects reusing a paired buy with a different sell and keeps the original link', async () => {
        const importer = createImporter({ adapter: createFakeAdapter({ fillsByOrder: legs, orders }) });
        const first = await importer.importPair({ buyOrderId: 'buy-1', sellOrderId: 'sell-1' });
        assert.equal(first.success, true);
        const before = durable();

        const second = await importer.importPair({ buyOrderId: 'buy-1', sellOrderId: 'sell-2' });

        assert.equal(second.success, false);
        assert.match(second.error, /Buy order buy-1 already belongs to manual trade/);
        assert.deepEqual(durable(), before, 'no ledger or store state changed');
        assert.equal(fillLedger.getFillsForOrder('buy-1')[0].sellOrderId, 'sell-1');
        assert.deepEqual(fillLedger.getFillsForOrder('sell-2'), []);
        assert.equal(store.isFillDismissed('sell-2'), false);
      });

      it('rejects reusing a paired sell with a different buy without ingesting it', async () => {
        const importer = createImporter({ adapter: createFakeAdapter({ fillsByOrder: legs, orders }) });
        assert.equal((await importer.importPair({ buyOrderId: 'buy-1', sellOrderId: 'sell-1' })).success, true);
        const before = durable();

        const second = await importer.importPair({ buyOrderId: 'buy-2', sellOrderId: 'sell-1' });

        assert.equal(second.success, false);
        assert.match(second.error, /Sell order sell-1 already belongs to manual trade/);
        assert.deepEqual(durable(), before);
        assert.deepEqual(fillLedger.getFillsForOrder('buy-2'), []);
        assert.equal(store.isFillDismissed('buy-2'), false);
      });

      it('rejects a buy the ledger already links to another sell even with no manual record', async () => {
        fillLedger.ingestFill({ ...legs['buy-1'][0], orderId: 'buy-1', fee_asset: 'USDC' }, null, { cycleId: null });
        fillLedger.annotateFillsByOrderId('buy-1', { sellOrderId: 'engine-tp-1' });
        const adapter = createFakeAdapter({ fillsByOrder: legs, orders });

        const result = await createImporter({ adapter }).importPair({ buyOrderId: 'buy-1', sellOrderId: 'sell-1' });

        assert.equal(result.success, false);
        assert.match(result.error, /already linked to sell engine-tp-1/);
        assert.equal(fillLedger.getFillsForOrder('buy-1')[0].sellOrderId, 'engine-tp-1');
        assert.deepEqual(adapter.calls.getOrderFills, [], 'a known conflict fails before any exchange read');
        assert.equal(store.getAll().length, 0);
      });

      it('rejects a sell the engine already booked against a body', async () => {
        fillLedger.ingestFill({ ...legs['sell-1'][0], orderId: 'sell-1', fee_asset: 'USDC' }, null, { cycleId: null });
        fillLedger.annotateFillsByOrderId('sell-1', { bodyId: 'body-9', bodyPnl: 12.5 });

        const result = await createImporter({ adapter: createFakeAdapter({ fillsByOrder: legs, orders }) })
          .importPair({ buyOrderId: 'buy-1', sellOrderId: 'sell-1' });

        assert.equal(result.success, false);
        assert.match(result.error, /already booked by the engine against body body-9/);
        assert.deepEqual(fillLedger.getFillsForOrder('buy-1'), []);
        assert.equal(store.getAll().length, 0);
      });

      it('rejects a buy owned by a buy-first body import', async () => {
        const importer = createImporter({ adapter: createFakeAdapter({ fillsByOrder: legs, orders }), injectBody: null });
        assert.equal((await importer.importBuy({ buyOrderId: 'buy-1', createBody: true })).success, true);
        const before = durable();

        const result = await importer.importPair({ buyOrderId: 'buy-1', sellOrderId: 'sell-1' });

        assert.equal(result.success, false);
        assert.match(result.error, /Buy order buy-1 already belongs to manual trade/);
        assert.deepEqual(durable(), before);
        assert.equal(readRegimeStateFile().position.celestialBodies.length, 1);
      });

      it('rejects a buy owned only by a persisted engine body', async () => {
        const { loadFundRegimeState, saveFundRegimeState } = require('../src/regime/regime-state-store');
        const saved = loadFundRegimeState(EXCHANGE, PAIR);
        const { createNewBody } = require('../src/regime/celestial-hierarchy');
        saved.position.celestialBodies = [{ ...createNewBody({ assetQty: 0, avgPrice: 0, costBasis: 0 }, 'buy-1'), id: 'engine-body', buyOrders: [] }];
        saveFundRegimeState(EXCHANGE, PAIR, saved);

        const result = await createImporter({ adapter: createFakeAdapter({ fillsByOrder: legs, orders }) })
          .importPair({ buyOrderId: 'buy-1', sellOrderId: 'sell-1' });

        assert.equal(result.success, false);
        assert.match(result.error, /Celestial body engine-body already owns buy buy-1/);
        assert.equal(fillLedger.getFillCount(), 0);
        assert.equal(store.getAll().length, 0);
      });

      it('rejects pairing a pending sell-first recovery with another order', async () => {
        const importer = createImporter({
          adapter: createFakeAdapter({ fillsByOrder: { ...legs, 'recovery-1': legs['buy-2'] }, orders }),
        });
        const sold = await importer.importSell({ sellOrderId: 'sell-1', recoveryBuyPrice: '91000' });
        assert.equal(sold.trade.status, STATUS.BUY_PENDING);
        const before = durable();

        const otherBuy = await importer.importPair({ buyOrderId: 'buy-1', sellOrderId: 'sell-1' });
        const otherSell = await importer.importPair({ buyOrderId: 'recovery-1', sellOrderId: 'sell-2' });

        assert.equal(otherBuy.success, false);
        assert.match(otherBuy.error, /Sell order sell-1 already belongs to manual trade/);
        assert.equal(otherSell.success, false);
        assert.match(otherSell.error, /Buy order recovery-1 already belongs to manual trade/);
        assert.deepEqual(durable(), before);
        assert.equal(store.getById(sold.trade.id).status, STATUS.BUY_PENDING);
      });

      it('settles concurrent conflicting pairs with exactly one owner', async () => {
        // Every fetch yields, so the three requests interleave unless locked.
        const base = createFakeAdapter({ fillsByOrder: legs, orders });
        const adapter = {
          ...base,
          getOrderFills: async (orderId) => { await sleepTick(); return base.getOrderFills(orderId); },
          getOrder: async (orderId) => { await sleepTick(); return base.getOrder(orderId); },
        };
        const importer = createImporter({ adapter });

        const results = await Promise.all([
          importer.importPair({ buyOrderId: 'buy-1', sellOrderId: 'sell-1' }),
          importer.importPair({ buyOrderId: 'buy-1', sellOrderId: 'sell-2' }),
          importer.importPair({ buyOrderId: 'buy-2', sellOrderId: 'sell-1' }),
        ]);

        assert.deepEqual(results.map((r) => r.success), [true, false, false]);
        assert.equal(store.getAll().length, 1);
        assert.equal(fillLedger.getFillsForOrder('buy-1')[0].sellOrderId, 'sell-1');
        assert.deepEqual(fillLedger.getFillsForOrder('buy-2'), []);
        assert.deepEqual(fillLedger.getFillsForOrder('sell-2'), []);
      });

      it('settles pairs that take the same ids in opposite roles without deadlock', async () => {
        const base = createFakeAdapter({ fillsByOrder: legs, orders });
        const adapter = { ...base, getOrderFills: async (orderId) => { await sleepTick(); return base.getOrderFills(orderId); } };
        const importer = createImporter({ adapter });

        // buy:buy-1 + sell:sell-1 and buy:sell-1 + sell:buy-1 share no lock,
        // and a third pair queues behind the first on both of its keys.
        const results = await Promise.all([
          importer.importPair({ buyOrderId: 'buy-1', sellOrderId: 'sell-1' }),
          importer.importPair({ buyOrderId: 'sell-1', sellOrderId: 'buy-1' }),
          importer.importPair({ buyOrderId: 'buy-1', sellOrderId: 'sell-1' }),
        ]);

        assert.equal(results[0].success, true);
        assert.equal(results[1].success, false, 'swapped roles fail identity checks');
        assert.equal(results[2].success, true, 'the exact retry is idempotent');
        assert.equal(results[2].trade.id, results[0].trade.id);
        assert.equal(store.getAll().length, 1);
      });

      it('retries the exact pair after the store write was lost, without a duplicate', async () => {
        const importer = createImporter({ adapter: createFakeAdapter({ fillsByOrder: legs, orders }) });
        assert.equal((await importer.importPair({ buyOrderId: 'buy-1', sellOrderId: 'sell-1' })).success, true);

        // Simulate a crash after the ledger persisted but before the store
        // did: the ledger keeps buy-1 -> sell-1, manual-trades.json is gone.
        fs.rmSync(path.join(fundPaths.resolveFundDataDir(EXCHANGE, PAIR), 'manual-trades.json'));
        const { createManualTradeStore } = require('../src/ledger/manual-trade-store');
        store = createManualTradeStore(EXCHANGE, PAIR);
        store.load();

        const retried = await createImporter({ adapter: createFakeAdapter({ fillsByOrder: legs, orders }) })
          .importPair({ buyOrderId: 'buy-1', sellOrderId: 'sell-1' });

        assert.equal(retried.success, true);
        assert.equal(readManualTradesFile().trades.length, 1);
        assert.equal(fillLedger.getFillsForOrder('buy-1').length, 1);
        assert.equal(fillLedger.getFillsForOrder('buy-1')[0].sellOrderId, 'sell-1');
      });
    });
  });

  // -----------------------------------------------------------------------
  // Sell-first recovery links (#3621)
  // -----------------------------------------------------------------------
  describe('sell-first recovery link ownership (#3621)', () => {
    const fills = {
      'sell-1': [makeFill({ tradeId: 'link-sell-1', side: 'sell', price: 100000, size: 0.003 })],
      'sell-2': [makeFill({ tradeId: 'link-sell-2', side: 'sell', price: 100000, size: 0.003 })],
      'buy-1': [makeFill({ tradeId: 'link-buy-1', price: 95000, size: 0.003 })],
    };
    const FILLED = { status: 'FILLED', completionPercentage: 100, filledSize: 0.003 };

    const setup = () => {
      const orders = { 'sell-1': { status: 'FILLED', side: 'sell' }, 'sell-2': { status: 'FILLED', side: 'sell' } };
      const adapter = createFakeAdapter({ fillsByOrder: { ...fills }, orders });
      return { adapter, orders, importer: createImporter({ adapter }) };
    };
    const snapshot = () => ({
      trades: readManualTradesFile()?.trades || [],
      ledger: JSON.parse(JSON.stringify(fillLedger.getAllFills())),
    });
    const ownRows = (metadata) => {
      fillLedger.ingestFill({ ...fills['buy-1'][0], orderId: 'buy-1', fee_asset: 'USDC' }, null, { cycleId: null });
      fillLedger.annotateFillsByOrderId('buy-1', metadata);
    };
    const persistBody = () => {
      const { loadFundRegimeState, saveFundRegimeState } = require('../src/regime/regime-state-store');
      const { createNewBody } = require('../src/regime/celestial-hierarchy');
      const saved = loadFundRegimeState(EXCHANGE, PAIR);
      saved.position.celestialBodies = [{ ...createNewBody({ assetQty: 0, avgPrice: 0, costBasis: 0 }, 'buy-1'), id: 'engine-body' }];
      saveFundRegimeState(EXCHANGE, PAIR, saved);
    };
    const otherTrade = async (importer) => {
      const other = await importer.importSell({ sellOrderId: 'sell-2', existingBuyOrderId: 'buy-1' });
      assert.equal(other.success, true);
    };

    const corruptRegimeState = () => {
      const dir = fundPaths.resolveFundDataDir(EXCHANGE, PAIR);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'regime-state.json'), '{');
    };

    /**
     * Ways another owner can already hold buy-1.
     * @type {Array<[string, (importer: any) => void|Promise<void>, RegExp]>}
     */
    const owners = [
      ['a body on its ledger rows', () => ownRows({ bodyId: 'body-9', isBodyOwned: true }), /owned by celestial body body-9/],
      ['a body in regime-state.json', persistBody, /Celestial body engine-body already owns buy buy-1/],
      ['unreadable regime state', corruptRegimeState, /Cannot verify body ownership/],
      ['another manual trade', otherTrade, /already belongs to manual trade/],
      ['a link to another sell', () => ownRows({ sellOrderId: 'engine-tp' }), /already linked to sell engine-tp/],
      ['consumption by another sale', () => ownRows({ consumedBy: { 'engine-tp': 0.001 } }), /already consumed by sale engine-tp/],
    ];

    for (const [name, own, error] of owners) {
      it(`importSell refuses a buy held by ${name} and changes nothing`, async () => {
        const { importer } = setup();
        await own(importer);
        const before = snapshot();

        const result = await importer.importSell({ sellOrderId: 'sell-1', existingBuyOrderId: 'buy-1' });

        assert.equal(result.success, false);
        assert.match(result.error, error);
        assert.deepEqual(snapshot(), before);
      });

      it(`retryRecovery refuses a buy held by ${name}`, async () => {
        const { importer } = setup();
        const { trade } = await importer.importSell({ sellOrderId: 'sell-1' });
        await own(importer);
        const before = snapshot();

        const result = await importer.retryRecovery({ tradeId: trade.id, existingBuyOrderId: 'buy-1' });

        assert.equal(result.success, false);
        assert.match(result.error, error);
        assert.deepEqual(snapshot(), before);
      });

      it(`checkPendingBuy leaves a buy held by ${name} untouched`, async () => {
        const { importer, orders } = setup();
        const { trade } = await importer.importSell({ sellOrderId: 'sell-1', existingBuyOrderId: 'buy-1' });
        // Ownership that appears after the link, as an engine or a paired import would leave it.
        if (own === otherTrade) {
          const { id } = store.addManualSell({ sellOrderId: 'sell-2', sellPrice: 100000, sellSize: 0.003, sellQuoteAmount: 300, sellTimestamp: 1, sellFillTradeIds: [] });
          store.linkExistingBuy(id, 'buy-1');
        } else {
          await own(importer);
        }
        orders['buy-1'] = FILLED;
        const ledger = snapshot().ledger;

        const result = await importer.checkPendingBuy({ tradeId: trade.id });

        assert.equal(result.success, false);
        assert.match(result.error, error);
        assert.deepEqual(snapshot().ledger, ledger);
        assert.equal(store.getById(trade.id).status, STATUS.BUY_PENDING);
        assert.match(store.getById(trade.id).lastCheck.error, error);
      });
    }

    for (const [name, order, error] of /** @type {const} */ ([
      ['cancelled with no executions', { status: 'CANCELLED', completionPercentage: 0, filledSize: 0 }, /no executions/],
      ['larger than the sell', { status: 'FILLED', completionPercentage: 100, filledSize: 0.005 }, /more than the 0\.003/],
    ])) {
      it(`importSell refuses a linked buy ${name} before ingesting the sell`, async () => {
        const { importer, orders } = setup();
        orders['buy-1'] = order;

        const result = await importer.importSell({ sellOrderId: 'sell-1', existingBuyOrderId: 'buy-1' });

        assert.equal(result.success, false);
        assert.match(result.error, error);
        assert.equal(fillLedger.getFillCount(), 0);
        assert.deepEqual(store.getAll(), []);
      });
    }

    it('sizes a cancelled buy by what it executed, on a first and a replacement link', async () => {
      const { importer, orders } = setup();
      // 0.003 of a 0.005 order: it covers the sell and can fill no further.
      orders['buy-1'] = { status: 'CANCELLED', completionPercentage: 60, filledSize: 0.003 };
      orders['buy-2'] = orders['buy-1'];

      const first = await importer.importSell({ sellOrderId: 'sell-1', existingBuyOrderId: 'buy-1' });
      const { trade } = await importer.importSell({ sellOrderId: 'sell-2' });
      const replacement = await importer.retryRecovery({ tradeId: trade.id, existingBuyOrderId: 'buy-2' });

      assert.equal(first.success, true);
      assert.equal(replacement.success, true);
    });

    it('rechecks ownership after the order lookup before linking a replacement', async () => {
      const { importer, adapter } = setup();
      const { trade } = await importer.importSell({ sellOrderId: 'sell-1' });
      const getOrder = adapter.getOrder;
      adapter.getOrder = async (orderId) => {
        const order = await getOrder(orderId);
        ownRows({ sellOrderId: 'engine-tp' });
        return order;
      };

      const result = await importer.retryRecovery({ tradeId: trade.id, existingBuyOrderId: 'buy-1' });

      assert.match(result.error, /already linked to sell engine-tp/);
      assert.equal(store.getById(trade.id).buyOrderId, null);
    });

    it('accepts re-running importSell with the buy it already linked, before and after it settles', async () => {
      const { importer, orders } = setup();
      const payload = { sellOrderId: 'sell-1', existingBuyOrderId: 'buy-1' };
      const first = await importer.importSell(payload);
      assert.equal((await importer.importSell(payload)).success, true);
      orders['buy-1'] = FILLED;
      assert.equal((await importer.checkPendingBuy({ tradeId: first.trade.id })).completed, true);

      const again = await importer.importSell(payload);

      assert.equal(again.success, true);
      assert.equal(again.trade.status, STATUS.COMPLETED);
      assert.equal(again.trade.recoveryAttempts.length, 1);
    });

    for (const [name, metadata] of /** @type {const} */ ([
      ['this sell\'s link and the seal derived from it', { sellOrderId: 'sell-1', consumedBy: { __legacy__: 0.003 } }],
      ['this sell\'s consumption record', { consumedBy: { 'sell-1': 0.003 } }],
    ])) {
      it(`settles a buy whose rows already carry ${name}`, async () => {
        const { importer, orders } = setup();
        const { trade } = await importer.importSell({ sellOrderId: 'sell-1', existingBuyOrderId: 'buy-1' });
        ownRows(metadata);
        orders['buy-1'] = FILLED;

        const result = await importer.checkPendingBuy({ tradeId: trade.id });

        assert.equal(result.success, true);
        assert.equal(result.completed, true);
      });
    }

    it('holds the excess of an oversized linked buy open instead of booking it as reserves', async () => {
      const { importer, orders, adapter } = setup();
      const { trade } = await importer.importSell({ sellOrderId: 'sell-1', existingBuyOrderId: 'buy-1' });
      orders['buy-1'] = { status: 'FILLED', completionPercentage: 100, filledSize: 0.005 };
      adapter.getOrderFills = async () => [makeFill({ tradeId: 'link-big', orderId: 'buy-1', productId: PAIR, price: 95000, size: 0.005 })];

      const result = await importer.checkPendingBuy({ tradeId: trade.id });

      assert.equal(result.completed, true);
      const [row] = fillLedger.getFillsForOrder('buy-1');
      assert.deepEqual(row.consumedBy, { 'sell-1': 0.003 });
      assert.equal(row.sellOrderId, 'sell-1');
      const pnl = fillLedger.getDerivedRealizedPnL();
      assert.ok(Math.abs(pnl.heldOpenAssetQty - 0.002) < 1e-9);
      assert.equal(pnl.realizedAssetPnL, 0);
    });

    for (const [name, run] of /** @type {const} */ ([
      ['importSell', (importer) => importer.importSell({ sellOrderId: 'sell-1', existingBuyOrderId: 'buy-1' })],
      ['retryRecovery', (importer, tradeId) => importer.retryRecovery({ tradeId, existingBuyOrderId: 'buy-1' })],
      ['checkPendingBuy', (importer, tradeId) => importer.checkPendingBuy({ tradeId })],
    ])) {
      it(`${name} takes the buy's lock before the sell's`, async () => {
        const { importer } = setup();
        const { trade } = await importer.importSell({
          sellOrderId: 'sell-1', ...(name === 'checkPendingBuy' ? { existingBuyOrderId: 'buy-1' } : {}),
        });
        let pending;
        let settled = false;

        await store.withBuyLock('buy-1', async () => {
          pending = run(importer, trade.id).then((result) => { settled = true; return result; });
          for (let i = 0; i < 5; i++) await sleepTick();
          assert.equal(settled, false, 'it waits for the buy');
          // Holding the sell's lock while waiting would hang this, the deadlock.
          let sellFree = false;
          const probe = store.withSellLock('sell-1', async () => { sellFree = true; });
          for (let i = 0; i < 5; i++) await sleepTick();
          assert.equal(sellFree, true, 'the sell is still free while it waits');
          await probe;
        });

        assert.equal((await pending).success, true);
      });
    }

    it('reports a trade removed while a check waits for the buy', async () => {
      const { importer } = setup();
      const { trade } = await importer.importSell({ sellOrderId: 'sell-1', existingBuyOrderId: 'buy-1' });
      let pending;

      await store.withBuyLock('buy-1', async () => {
        pending = importer.checkPendingBuy({ tradeId: trade.id });
        store.removeTrade(trade.id);
      });

      assert.deepEqual(await pending, { success: false, error: `Manual trade ${trade.id} not found` });
    });

    it('takes the new buy\'s lock when the attempt changes while a check waits', async () => {
      const { importer, orders } = setup();
      const { trade } = await importer.importSell({ sellOrderId: 'sell-1', existingBuyOrderId: 'buy-1' });
      orders['buy-2'] = { status: 'OPEN', completionPercentage: 0 };
      let pending;
      let settled = false;

      await store.withBuyLock('buy-2', async () => {
        await store.withBuyLock('buy-1', async () => {
          pending = importer.checkPendingBuy({ tradeId: trade.id }).then((result) => { settled = true; return result; });
          store.getById(trade.id).buyOrderId = 'buy-2';
          store.getById(trade.id).recoveryAttempts[0].orderId = 'buy-2';
        });
        for (let i = 0; i < 5; i++) await sleepTick();
        assert.equal(settled, false, 'it waits for the new buy');
      });

      assert.equal((await pending).orderStatus, 'OPEN');
    });
  });

  // -----------------------------------------------------------------------
  // checkPendingBuy
  // -----------------------------------------------------------------------
  describe('checkPendingBuy', () => {
    const sellFills = [makeFill({ tradeId: 'chk-sell-1', side: 'sell', price: 100000, size: 0.003 })];
    const buyFills = [makeFill({ tradeId: 'chk-buy-1', side: 'buy', price: 95000, size: 0.003 })];

    /** Import a sell with a pending recovery buy and return its trade id. */
    const seedPendingTrade = async (adapter) => {
      const result = await createImporter({ adapter }).importSell({
        sellOrderId: 'sell-1',
        recoveryBuyPrice: '95000',
      });
      assert.equal(result.success, true);
      return result.trade.id;
    };

    const seedUnconfirmedBuy = async () => {
      const adapter = createFakeAdapter({ fillsByOrder: { 'sell-1': sellFills } });
      const { trade } = await createImporter({ adapter }).importSell({ sellOrderId: 'sell-1' });
      const intent = store.recordRecoveryIntent(trade.id, { productId: PAIR, size: 0.003, price: 95000 });
      return { tradeId: trade.id, intent };
    };

    it('reports a blocked recovery lookup and keeps the intent', async () => {
      const { tradeId, intent } = await seedUnconfirmedBuy();
      const adapter = {
        ...createFakeAdapter(),
        findOrderByClientOrderId: async () => { throw new Error('503 upstream'); },
      };
      const result = await createImporter({ adapter }).checkPendingBuy({ tradeId });
      const trade = store.getById(tradeId);
      assert.equal(result.success, false);
      assert.ok(result.error.includes(intent.clientOrderId));
      assert.match(result.error, /503 upstream/);
      assert.equal(trade.lastCheck.error, result.error);
      assert.deepEqual(trade.recoveryIntent, intent);
      assert.deepEqual(adapter.calls.getOrder, []);
      assert.deepEqual(adapter.calls.placeLimitBuy, []);
    });

    it('returns the release notice when the exchange confirms absence', async () => {
      const { tradeId, intent } = await seedUnconfirmedBuy();
      const adapter = { ...createFakeAdapter(), findOrderByClientOrderId: async () => null };
      const result = await createImporter({ adapter }).checkPendingBuy({ tradeId });
      assert.equal(result.success, true);
      assert.equal(result.released, true);
      assert.ok(result.message.includes(intent.clientOrderId));
      assert.equal(result.trade.lastCheck.message, result.message);
      assert.equal(result.trade.recoveryIntent, null);
      assert.equal(result.trade.status, STATUS.SELL_RECORDED);
      assert.deepEqual(adapter.calls.getOrder, []);
      assert.deepEqual(adapter.calls.placeLimitBuy, []);
    });

    it('adopts and settles the confirmed buy in one check', async () => {
      const { tradeId, intent } = await seedUnconfirmedBuy();
      const buyOrderId = 'found-buy';
      const adapter = {
        ...createFakeAdapter({
          fillsByOrder: { [buyOrderId]: buyFills },
          orders: { [buyOrderId]: { status: 'FILLED', filledSize: 0.003 } },
        }),
        findOrderByClientOrderId: async (clientOrderId) => {
          assert.equal(clientOrderId, intent.clientOrderId);
          return { orderId: buyOrderId, status: 'FILLED', filledSize: 0.003 };
        },
      };
      const result = await createImporter({ adapter }).checkPendingBuy({ tradeId });
      assert.equal(result.success, true);
      assert.equal(result.filled, true);
      assert.equal(result.trade.status, STATUS.COMPLETED);
      assert.equal(result.trade.recoveryIntent, null);
      assert.deepEqual(adapter.calls.getOrder, [buyOrderId]);
      assert.deepEqual(adapter.calls.placeLimitBuy, []);
      assert.equal(fillLedger.getFillsForOrder(buyOrderId)[0].sellOrderId, 'sell-1');
    });

    it('completes the trade and pairs the buy fills when the order is FILLED', async () => {
      const adapter = createFakeAdapter({ fillsByOrder: { 'sell-1': sellFills } });
      const tradeId = await seedPendingTrade(adapter);
      const buyOrderId = store.getById(tradeId).buyOrderId;

      const checker = createImporter({
        adapter: createFakeAdapter({
          fillsByOrder: { [buyOrderId]: buyFills },
          orders: { [buyOrderId]: { status: 'FILLED', completionPercentage: 100 } },
        }),
      });
      const result = await checker.checkPendingBuy({ tradeId });

      assert.equal(result.success, true);
      assert.equal(result.filled, true);
      assert.equal(result.trade.status, STATUS.COMPLETED);
      assert.equal(result.trade.buySize, 0.003);
      assert.equal(result.trade.buyPrice, 95000);

      const buyRows = fillLedger.getFillsForOrder(buyOrderId);
      assert.equal(buyRows.length, 1);
      // The recovery buy closes the manual sell — pair it so it is not
      // counted as an open position.
      assert.equal(buyRows[0].sellOrderId, 'sell-1');
      assert.equal(buyRows[0].cycleId, null);
    });

    it('settles a zero-fill cancelled buy as terminal without mutating the ledger (#1034)', async () => {
      const adapter = createFakeAdapter({ fillsByOrder: { 'sell-1': sellFills } });
      const tradeId = await seedPendingTrade(adapter);
      const buyOrderId = store.getById(tradeId).buyOrderId;
      const fillCountBefore = fillLedger.getFillCount();

      const cancelAdapter = createFakeAdapter({
        orders: { [buyOrderId]: { status: 'CANCELLED', completionPercentage: 0, filledSize: 0 } },
      });
      const result = await createImporter({ adapter: cancelAdapter }).checkPendingBuy({ tradeId });

      assert.equal(result.success, true);
      assert.equal(result.cancelled, true);
      assert.equal(result.remainingSize, 0.003);
      assert.equal(fillLedger.getFillCount(), fillCountBefore);
      // Executions are reconciled from the order's own fills before deciding.
      assert.deepEqual(cancelAdapter.calls.getOrderFills, [buyOrderId]);
      const trade = store.getById(tradeId);
      assert.equal(trade.status, STATUS.BUY_CANCELLED);
      assert.equal(trade.buyOrderId, buyOrderId, 'the terminal order id is retained as history');
      assert.equal(trade.recoveryAttempts.length, 1);
      assert.equal(trade.recoveryAttempts[0].outcome, 'cancelled');
      assert.equal(trade.recoveryAttempts[0].exchangeStatus, 'CANCELLED');
      assert.match(trade.lastCheck.message, /no executions/);
      // A terminal order needs no orphan protection any more.
      assert.equal(pendingBuyOrderIds().has(buyOrderId), false);
    });

    it('reports an open order without mutating the ledger', async () => {
      const adapter = createFakeAdapter({ fillsByOrder: { 'sell-1': sellFills } });
      const tradeId = await seedPendingTrade(adapter);
      const buyOrderId = store.getById(tradeId).buyOrderId;
      const fillCountBefore = fillLedger.getFillCount();

      const openAdapter = createFakeAdapter({
        orders: { [buyOrderId]: { status: 'OPEN', completionPercentage: 40 } },
      });
      const result = await createImporter({ adapter: openAdapter }).checkPendingBuy({ tradeId });

      assert.equal(result.success, true);
      assert.equal(result.orderStatus, 'OPEN');
      assert.equal(result.filledPercent, 40);
      assert.equal(fillLedger.getFillCount(), fillCountBefore);
      assert.equal(store.getById(tradeId).status, STATUS.BUY_PENDING);
    });

    it('rejects an unknown trade id', async () => {
      const result = await createImporter({ adapter: createFakeAdapter() })
        .checkPendingBuy({ tradeId: 'nope' });
      assert.deepEqual(result, { success: false, error: 'Manual trade nope not found' });
    });

    it('is a no-op for a trade with no pending buy', async () => {
      const adapter = createFakeAdapter({ fillsByOrder: { 'sell-1': sellFills } });
      const imported = await createImporter({ adapter }).importSell({ sellOrderId: 'sell-1' });
      const result = await createImporter({ adapter }).checkPendingBuy({ tradeId: imported.trade.id });

      assert.equal(result.success, true);
      assert.equal(result.message, 'No pending buy to check');
      assert.deepEqual(adapter.calls.getOrder, []);
    });
  });

  // -----------------------------------------------------------------------
  // Terminal recovery attempts and their continuation (issue #1034)
  // -----------------------------------------------------------------------
  describe('checking a pending take-profit', () => {
    const buyOrderId = 'manual-buy';
    const sellOrderId = 'body-tp';
    let importer;
    let adapter;
    let trade;

    beforeEach(async () => {
      adapter = createFakeAdapter({ fillsByOrder: {
        [buyOrderId]: [makeFill({ tradeId: 'manual-buy-fill', size: 0.005 })],
      } });
      importer = createImporter({ adapter, injectBody: async () => ({ tpPlaced: true }) });
      const imported = await importer.importBuy({ buyOrderId, createBody: true });
      assert.equal(imported.success, true);
      trade = imported.trade;
      assert.equal(trade.status, STATUS.TP_PENDING);
    });

    const check = () => importer.checkPendingBuy({ tradeId: trade.id });

    const ingestSell = (orderId, tradeId, size, price, tradeTime) => {
      fillLedger.ingestFill({ orderId, tradeId, side: 'sell', size, price, netFee: 0, tradeTime },
        null, { skipPersist: true, cycleId: null });
    };

    it('reports the live body and its resting order after acquiring the buy lock', async () => {
      const { saveFundRegimeState } = require('../src/regime/regime-state-store');
      const { createInitialRegimePositionState, createInitialRegimeState } = require('../src/regime/regime-state-store');
      const { createNewBody } = require('../src/regime/celestial-hierarchy');
      const body = createNewBody({ assetQty: 0, avgPrice: 0, costBasis: 0 }, buyOrderId);
      saveFundRegimeState(EXCHANGE, PAIR, {
        position: { ...createInitialRegimePositionState(), celestialBodies: [{ ...body, id: 'merged-body', tpOrderId: sellOrderId, tpPrice: 110000 }] },
        regime: createInitialRegimeState(),
      });
      let pending;
      await store.withBuyLock(buyOrderId, async () => {
        pending = check();
        await sleepTick();
        assert.equal(store.getById(trade.id).lastCheck, undefined);
      });
      const result = await pending;

      assert.equal(result.success, true);
      assert.equal(result.trade.status, STATUS.TP_PENDING);
      assert.match(result.message, /Body merged-body is active \(TP pending\).*body-tp.*110000/);
      assert.equal(readManualTradesFile().trades[0].lastCheck.message, result.message);
      assert.deepEqual(adapter.calls.getOrder, []);
    });

    for (const linkage of ['consumedBy', 'sellOrderId']) {
      it(`completes a retired body's trade from the booked sell linked through ${linkage}`, async () => {
        const bookedBodyId = linkage === 'consumedBy' ? 'merged-body' : trade.bodyId;
        fillLedger.annotateFillsByOrderId(buyOrderId, linkage === 'consumedBy'
          ? { consumedBy: { [sellOrderId]: 0.005 } }
          : { sellOrderId });
        ingestSell(sellOrderId, 'sell-later', 0.003, 120000, '2026-09-02T12:01:00Z');
        ingestSell(sellOrderId, 'sell-earlier', 0.001, 100000, '2026-09-02T12:00:00Z');
        fillLedger.commitSellBooking(sellOrderId, { bodyId: bookedBodyId, isBodyOwned: true, bodyPnl: 60 }, { soldSize: 0.004 });
        fillLedger.persist();

        const [result, concurrent] = await Promise.all([check(), check()]);
        assert.equal(result.success, true);
        assert.equal(result.completed, true);
        assert.match(result.message, /closed by take-profit sell body-tp/);
        assert.deepEqual(concurrent, result);
        assert.equal(result.trade.status, STATUS.COMPLETED);
        assert.equal(result.trade.sellOrderId, sellOrderId);
        assert.equal(result.trade.sellPrice, 115000);
        assert.equal(result.trade.sellSize, 0.004);
        assert.equal(result.trade.sellQuoteAmount, 460);
        assert.equal(result.trade.sellTimestamp, Date.parse('2026-09-02T12:01:00Z'));
        assert.deepEqual(result.trade.sellFillTradeIds, ['sell-earlier', 'sell-later']);
        assert.equal(result.trade.lastCheck.message, result.message);
        assert.deepEqual(readManualTradesFile().trades[0], result.trade);
        assert.deepEqual(adapter.calls.getOrder, []);
        assert.deepEqual(adapter.calls.getOrderFills, [buyOrderId]);
      });
    }

    it('reports missing body evidence, including when linked sells are only attributed or partially booked', async () => {
      const assertMissing = async () => {
        const result = await check();
        assert.equal(result.success, true);
        assert.equal(result.completed, undefined);
        assert.equal(result.trade.status, STATUS.TP_PENDING);
        assert.equal(result.trade.sellOrderId, null);
        assert.equal(result.message, `Body ${trade.bodyId} not found in active position or fill ledger`);
        assert.equal(readManualTradesFile().trades[0].lastCheck.message, result.message);
      };
      await assertMissing();

      ingestSell(sellOrderId, 'partial-sell', 0.001, 110000, '2026-09-02T12:00:00Z');
      fillLedger.annotateFillsByOrderId(buyOrderId, { sellOrderId });
      fillLedger.annotateFillsByOrderId(sellOrderId, { bodyId: trade.bodyId, isBodyOwned: true });
      await assertMissing();

      fillLedger.commitSellBooking(sellOrderId, { bodyId: trade.bodyId, isBodyOwned: true, bodyPnl: 10, partialFill: true }, { soldSize: 0.001 });
      fillLedger.annotateFillsByOrderId(buyOrderId, { consumedBy: { [sellOrderId]: 0.001 } });
      await assertMissing();
    });
  });

  describe('recovery after a terminal buy (#1034)', () => {
    const sellFills = [makeFill({ tradeId: 'rec-sell-1', side: 'sell', price: 100000, size: 0.003 })];
    const tick = () => new Promise((r) => setImmediate(r));

    /** Reload the store from disk, as a gateway/engine restart would. */
    const reloadStore = () => {
      const { createManualTradeStore } = require('../src/ledger/manual-trade-store');
      store = createManualTradeStore(EXCHANGE, PAIR);
      store.load();
      return store;
    };

    /**
     * Fake exchange whose order book is mutable per test: `orders[id]` is what
     * getOrder reports and `fills[id]` what getOrderFills returns.
     */
    const createExchange = () => {
      const orders = {};
      const fills = { 'sell-1': sellFills };
      const adapter = createFakeAdapter({ fillsByOrder: fills, orders });
      return { adapter, orders, fills };
    };

    /** Import the sell, place its recovery buy, and have the exchange cancel it. */
    const seedCancelled = async (ex, { executed = [] } = {}) => {
      const imported = await createImporter({ adapter: ex.adapter }).importSell({ sellOrderId: 'sell-1', recoveryBuyPrice: '95000' });
      assert.equal(imported.success, true);
      const buyOrderId = imported.trade.buyOrderId;
      const filledSize = executed.reduce((sum, f) => sum + f.size, 0);
      ex.orders[buyOrderId] = { status: 'CANCELLED', completionPercentage: (filledSize / 0.003) * 100, filledSize };
      ex.fills[buyOrderId] = executed;
      const checked = await createImporter({ adapter: ex.adapter }).checkPendingBuy({ tradeId: imported.trade.id });
      assert.equal(checked.success, true);
      return { tradeId: imported.trade.id, buyOrderId, checked };
    };

    it('keeps a zero-fill cancelled recovery terminal and recoverable across a cold reload', async () => {
      const ex = createExchange();
      const { tradeId, buyOrderId } = await seedCancelled(ex);

      reloadStore();
      const trade = store.getById(tradeId);
      assert.equal(trade.status, STATUS.BUY_CANCELLED);
      assert.equal(trade.recoveryAttempts[0].orderId, buyOrderId);
      assert.equal(trade.recoveryAttempts[0].outcome, 'cancelled');

      // Checking again neither re-polls the dead order nor changes the record.
      const again = await createImporter({ adapter: ex.adapter }).checkPendingBuy({ tradeId });
      assert.equal(again.message, 'No pending buy to check');
      assert.equal(store.getById(tradeId).status, STATUS.BUY_CANCELLED);
    });

    it('finishes the same trade through Retry recovery without re-importing the sell', async () => {
      const ex = createExchange();
      const { tradeId, buyOrderId } = await seedCancelled(ex);
      reloadStore();
      const sellRowsBefore = fillLedger.getFillsForOrder('sell-1').length;

      // Replaying the original import still never places a second order...
      const replay = await createImporter({ adapter: ex.adapter }).importSell({ sellOrderId: 'sell-1', recoveryBuyPrice: '95000' });
      assert.equal(replay.success, true);
      assert.equal(ex.adapter.calls.placeLimitBuy.length, 1);
      // ...and relinking through it points the operator at the row action.
      const relink = await createImporter({ adapter: ex.adapter }).importSell({ sellOrderId: 'sell-1', existingBuyOrderId: 'other' });
      assert.equal(relink.success, false);
      assert.match(relink.error, /Link replacement/);

      const retried = await createImporter({ adapter: ex.adapter }).retryRecovery({ tradeId, recoveryBuyPrice: 94000 });
      assert.equal(retried.success, true);
      assert.equal(retried.placed, true);
      assert.equal(ex.adapter.calls.placeLimitBuy.length, 2);
      assert.equal(ex.adapter.calls.placeLimitBuy[1].size, 0.003);
      assert.equal(ex.adapter.calls.placeLimitBuy[1].price, 94000);
      const newBuy = retried.trade.buyOrderId;
      assert.notEqual(newBuy, buyOrderId);
      assert.equal(retried.trade.status, STATUS.BUY_PENDING);
      assert.deepEqual(retried.trade.recoveryAttempts.map((a) => [a.orderId, a.outcome]), [[buyOrderId, 'cancelled'], [newBuy, null]]);
      assert.equal(pendingBuyOrderIds().has(newBuy), true);

      ex.orders[newBuy] = { status: 'FILLED', completionPercentage: 100, filledSize: 0.003 };
      ex.fills[newBuy] = [makeFill({ tradeId: 'rec-buy-2', price: 94000, size: 0.003 })];
      const done = await createImporter({ adapter: ex.adapter }).checkPendingBuy({ tradeId });
      assert.equal(done.success, true);
      assert.equal(done.trade.status, STATUS.COMPLETED);
      assert.equal(done.trade.buySize, 0.003);
      assert.equal(done.trade.buyPrice, 94000);
      assert.equal(store.getAll().length, 1, 'still one trade — the sell was never duplicated');
      assert.equal(fillLedger.getFillsForOrder('sell-1').length, sellRowsBefore);
      assert.equal(fillLedger.getFillsForOrder(newBuy)[0].sellOrderId, 'sell-1');
    });

    describe('durable intent on Retry recovery (#1058)', () => {
      /** Exchange book keyed by client order id, fed by accepted placements. */
      const withClientIdBook = (ex) => {
        const book = new Map();
        const basePlace = ex.adapter.placeLimitBuy;
        ex.adapter.placeLimitBuy = async (...args) => {
          const result = await basePlace(...args);
          if (result?.success) book.set(args[3].clientOrderId, { orderId: result.orderId, status: 'OPEN', filledSize: 0 });
          return result;
        };
        ex.adapter.lookups = [];
        ex.adapter.findOrderByClientOrderId = async (clientOrderId) => {
          ex.adapter.lookups.push(clientOrderId);
          return book.get(clientOrderId) || null;
        };
        return book;
      };

      it('never places a second replacement after a crash between acceptance and record', async () => {
        const ex = createExchange();
        withClientIdBook(ex);
        const { tradeId } = await seedCancelled(ex);

        store.recordRecoveryBuy = () => { throw new Error('simulated crash'); };
        await assert.rejects(() => createImporter({ adapter: ex.adapter }).retryRecovery({ tradeId, recoveryBuyPrice: 94000 }), /simulated crash/);
        assert.equal(ex.adapter.calls.placeLimitBuy.length, 2);
        reloadStore();
        const crashed = store.getById(tradeId);
        assert.equal(crashed.status, STATUS.BUY_CANCELLED, 'the restart sees only the cancelled attempt');
        assert.equal(crashed.recoveryIntent.clientOrderId, recoveryClientOrderId(tradeId, 2));
        assert.equal(ex.adapter.calls.placeLimitBuy[1].options.clientOrderId, crashed.recoveryIntent.clientOrderId);

        const retry = await createImporter({ adapter: ex.adapter }).retryRecovery({ tradeId, recoveryBuyPrice: 94000 });
        assert.equal(retry.success, false);
        assert.match(retry.error, /still active or unconfirmed/);
        assert.equal(ex.adapter.calls.placeLimitBuy.length, 2, 'no second replacement');
        const adopted = store.getById(tradeId);
        assert.equal(adopted.status, STATUS.BUY_PENDING);
        assert.equal(adopted.buyOrderId, 'recovery-2');
        assert.equal(adopted.recoveryIntent, null);
        assert.deepEqual(adopted.recoveryAttempts.map((a) => [a.orderId, a.outcome]), [['recovery-1', 'cancelled'], ['recovery-2', null]]);
      });

      it('adopts a thrown replacement whose order actually landed', async () => {
        const ex = createExchange();
        withClientIdBook(ex);
        const { tradeId } = await seedCancelled(ex);
        const basePlace = ex.adapter.placeLimitBuy;
        ex.adapter.placeLimitBuy = async (...args) => { await basePlace(...args); throw new Error('socket hang up'); };

        const retried = await createImporter({ adapter: ex.adapter }).retryRecovery({ tradeId, recoveryBuyPrice: 94000 });
        assert.equal(retried.success, true);
        assert.equal(retried.trade.buyOrderId, 'recovery-2');
        assert.equal(retried.trade.status, STATUS.BUY_PENDING);
        assert.equal(ex.adapter.calls.placeLimitBuy.length, 2);
        assert.equal(ex.adapter.calls.placeLimitBuy[1].size, 0.003, 'sized to the uncovered remainder');

        const again = await createImporter({ adapter: ex.adapter }).retryRecovery({ tradeId, recoveryBuyPrice: 94000 });
        assert.equal(again.success, false);
        assert.equal(ex.adapter.calls.placeLimitBuy.length, 2);
      });

      it('keeps Retry and Link blocked while the lookup fails, and releases on a positive not-found', async () => {
        const ex = createExchange();
        const { tradeId } = await seedCancelled(ex);
        ex.adapter.placeLimitBuy = async (productId, size, price, options) => {
          ex.adapter.calls.placeLimitBuy.push({ productId, size, price, options });
          throw new Error('ECONNRESET');
        };
        ex.adapter.findOrderByClientOrderId = async () => { throw new Error('503 Service Unavailable'); };

        const first = await createImporter({ adapter: ex.adapter }).retryRecovery({ tradeId, recoveryBuyPrice: 94000 });
        assert.equal(first.success, false);
        assert.match(first.error, /lookup failed \(503 Service Unavailable\)/);
        reloadStore();
        assert.ok(store.getById(tradeId).recoveryIntent);
        assert.match(store.getById(tradeId).lastCheck.error, /No new buy will be placed/);

        const retry = await createImporter({ adapter: ex.adapter }).retryRecovery({ tradeId, recoveryBuyPrice: 94000 });
        assert.equal(retry.success, false);
        ex.orders['manual-replacement'] = { side: 'BUY', productId: 'BTC-USDC', status: 'OPEN', filledSize: 0, completionPercentage: 0 };
        const link = await createImporter({ adapter: ex.adapter }).retryRecovery({ tradeId, existingBuyOrderId: 'manual-replacement' });
        assert.equal(link.success, false);
        assert.match(link.error, /may already be on the exchange/);
        assert.equal(ex.adapter.calls.placeLimitBuy.length, 2, 'only the original and the ambiguous replacement');
        assert.equal(store.getById(tradeId).status, STATUS.BUY_CANCELLED);

        ex.adapter.findOrderByClientOrderId = async () => null;
        const linked = await createImporter({ adapter: ex.adapter }).retryRecovery({ tradeId, existingBuyOrderId: 'manual-replacement' });
        assert.equal(linked.success, true);
        assert.equal(linked.trade.buyOrderId, 'manual-replacement');
        assert.equal(linked.trade.recoveryIntent, null);
      });
    });

    it('ingests a cancelled partial execution once and replaces only the remainder', async () => {
      const ex = createExchange();
      const partial = [makeFill({ tradeId: 'rec-part-1', price: 95000, size: 0.001 })];
      const { tradeId, buyOrderId, checked } = await seedCancelled(ex, { executed: partial });

      assert.equal(checked.cancelled, true);
      assert.equal(checked.recoveredSize, 0.001);
      assert.equal(checked.remainingSize, 0.002);
      const partialRows = fillLedger.getFillsForOrder(buyOrderId);
      assert.equal(partialRows.length, 1);
      assert.equal(partialRows[0].sellOrderId, 'sell-1', 'partial recovery closes part of the sell');
      assert.equal(store.getById(tradeId).status, STATUS.BUY_CANCELLED);

      // A repeated check and a reload never ingest the partial twice.
      await createImporter({ adapter: ex.adapter }).checkPendingBuy({ tradeId });
      reloadStore();
      assert.equal(fillLedger.getFillsForOrder(buyOrderId).length, 1);

      const retried = await createImporter({ adapter: ex.adapter }).retryRecovery({ tradeId, recoveryBuyPrice: '96000' });
      assert.equal(retried.success, true);
      assert.equal(ex.adapter.calls.placeLimitBuy[1].size, 0.002);

      const newBuy = retried.trade.buyOrderId;
      ex.orders[newBuy] = { status: 'FILLED', completionPercentage: 100, filledSize: 0.002 };
      ex.fills[newBuy] = [makeFill({ tradeId: 'rec-part-2', price: 96000, size: 0.002 })];
      const done = await createImporter({ adapter: ex.adapter }).checkPendingBuy({ tradeId });
      assert.equal(done.trade.status, STATUS.COMPLETED);
      assert.ok(Math.abs(done.trade.buySize - 0.003) < 1e-12);
      assert.ok(Math.abs(done.trade.buyPrice - (95000 * 0.001 + 96000 * 0.002) / 0.003) < 1e-6);
      assert.deepEqual(done.trade.buyFillTradeIds, ['rec-part-1', 'rec-part-2']);
    });

    it('completes the trade when a cancelled order had already recovered the full quantity', async () => {
      const ex = createExchange();
      const { tradeId, checked } = await seedCancelled(ex, { executed: [makeFill({ tradeId: 'rec-full', price: 95000, size: 0.003 })] });
      assert.equal(checked.completed, true);
      assert.equal(store.getById(tradeId).status, STATUS.COMPLETED);
      const retry = await createImporter({ adapter: ex.adapter }).retryRecovery({ tradeId, recoveryBuyPrice: 1 });
      assert.equal(retry.success, false);
      assert.equal(ex.adapter.calls.placeLimitBuy.length, 1);
    });

    it('keeps a cancellation whose executions are not yet visible pending, and blocks a retry', async () => {
      const ex = createExchange();
      const imported = await createImporter({ adapter: ex.adapter }).importSell({ sellOrderId: 'sell-1', recoveryBuyPrice: '95000' });
      const { id: tradeId, buyOrderId } = imported.trade;
      ex.orders[buyOrderId] = { status: 'CANCELLED', completionPercentage: 33, filledSize: 0.001 };
      ex.fills[buyOrderId] = [];

      const checked = await createImporter({ adapter: ex.adapter }).checkPendingBuy({ tradeId });
      assert.equal(checked.success, false);
      assert.match(checked.error, /only 0 is visible/);
      assert.equal(fillLedger.getFillsForOrder(buyOrderId).length, 0);
      const trade = store.getById(tradeId);
      assert.equal(trade.status, STATUS.BUY_PENDING);
      assert.equal(trade.buyOrderId, buyOrderId);
      assert.match(trade.lastCheck.error, /only 0 is visible/);

      const retry = await createImporter({ adapter: ex.adapter }).retryRecovery({ tradeId, recoveryBuyPrice: 95000 });
      assert.equal(retry.success, false);
      assert.match(retry.error, /still active or unconfirmed/);
      assert.equal(ex.adapter.calls.placeLimitBuy.length, 1);
    });

    it('keeps a cancellation pending when only its completion percentage reports executions', async () => {
      const ex = createExchange();
      const imported = await createImporter({ adapter: ex.adapter }).importSell({ sellOrderId: 'sell-1', recoveryBuyPrice: '95000' });
      const { id: tradeId, buyOrderId } = imported.trade;
      ex.orders[buyOrderId] = { status: 'CANCELLED', completionPercentage: 40 };
      ex.fills[buyOrderId] = [];

      const checked = await createImporter({ adapter: ex.adapter }).checkPendingBuy({ tradeId });
      assert.equal(checked.success, false);
      assert.match(checked.error, /0.0012 executed, but only 0 is visible/);
      assert.equal(store.getById(tradeId).status, STATUS.BUY_PENDING);

      // Once the executions surface, the same check settles the true remainder.
      ex.fills[buyOrderId] = [makeFill({ tradeId: 'late-1', price: 95000, size: 0.0012 })];
      const settled = await createImporter({ adapter: ex.adapter }).checkPendingBuy({ tradeId });
      assert.equal(settled.cancelled, true);
      assert.equal(settled.remainingSize, 0.0018);
    });

    it('keeps a percentage-only cancellation pending while some of its executions are still hidden', async () => {
      const ex = createExchange();
      const imported = await createImporter({ adapter: ex.adapter }).importSell({ sellOrderId: 'sell-1', recoveryBuyPrice: '95000' });
      const { id: tradeId, buyOrderId } = imported.trade;
      // 40% of the 0.003 placed = 0.0012 executed, but only 0.0006 is visible.
      ex.orders[buyOrderId] = { status: 'CANCELLED', completionPercentage: 40 };
      ex.fills[buyOrderId] = [makeFill({ tradeId: 'half-1', price: 95000, size: 0.0006 })];

      const checked = await createImporter({ adapter: ex.adapter }).checkPendingBuy({ tradeId });
      assert.equal(checked.success, false);
      assert.match(checked.error, /only 0.0006 is visible/);
      assert.equal(store.getById(tradeId).status, STATUS.BUY_PENDING);
      assert.equal(fillLedger.getFillsForOrder(buyOrderId).length, 0);
    });

    it('preserves the association and surfaces a failed status lookup', async () => {
      const ex = createExchange();
      const imported = await createImporter({ adapter: ex.adapter }).importSell({ sellOrderId: 'sell-1', recoveryBuyPrice: '95000' });
      const failing = { ...ex.adapter, getOrder: async () => { throw new Error('503 upstream'); } };

      const checked = await createImporter({ adapter: failing }).checkPendingBuy({ tradeId: imported.trade.id });
      assert.equal(checked.success, false);
      assert.match(checked.error, /503 upstream/);
      reloadStore();
      const trade = store.getById(imported.trade.id);
      assert.equal(trade.status, STATUS.BUY_PENDING);
      assert.equal(trade.buyOrderId, imported.trade.buyOrderId);
      assert.match(trade.lastCheck.error, /503 upstream/);
    });

    it('refuses to replace an attempt that is still open on the exchange', async () => {
      const ex = createExchange();
      const imported = await createImporter({ adapter: ex.adapter }).importSell({ sellOrderId: 'sell-1', recoveryBuyPrice: '95000' });
      const retry = await createImporter({ adapter: ex.adapter }).retryRecovery({ tradeId: imported.trade.id, existingBuyOrderId: 'other-buy' });
      assert.equal(retry.success, false);
      assert.match(retry.error, /still active or unconfirmed/);
      assert.deepEqual(ex.adapter.calls.getOrder, []);
      assert.equal(store.getById(imported.trade.id).buyOrderId, imported.trade.buyOrderId);
    });

    it('places one replacement across concurrent retry requests', async () => {
      const ex = createExchange();
      const { tradeId } = await seedCancelled(ex);
      /** @type {PromiseWithResolvers<void>} */
      const { promise: gate, resolve: release } = Promise.withResolvers();
      const basePlace = ex.adapter.placeLimitBuy;
      ex.adapter.placeLimitBuy = async (...args) => { const r = await basePlace(...args); await gate; return r; };

      const p1 = createImporter({ adapter: ex.adapter }).retryRecovery({ tradeId, recoveryBuyPrice: 94000 });
      while (ex.adapter.calls.placeLimitBuy.length < 2) await tick();
      const p2 = createImporter({ adapter: ex.adapter }).retryRecovery({ tradeId, recoveryBuyPrice: 94000 });
      const p3 = createImporter({ adapter: ex.adapter }).retryRecovery({ tradeId, existingBuyOrderId: 'manual-buy' });
      for (let i = 0; i < 5; i++) await tick();
      release();
      const [r1, r2, r3] = await Promise.all([p1, p2, p3]);

      assert.equal(r1.success, true);
      assert.equal(r2.success, false);
      assert.equal(r3.success, false);
      assert.equal(ex.adapter.calls.placeLimitBuy.length, 2, 'seed placement + exactly one replacement');
      assert.equal(store.getById(tradeId).recoveryAttempts.length, 2);
    });

    it('links a validated replacement and refuses invalid ones without changing the record', async () => {
      const ex = createExchange();
      const { tradeId, buyOrderId } = await seedCancelled(ex);
      const retry = (existingBuyOrderId) => createImporter({ adapter: ex.adapter }).retryRecovery({ tradeId, existingBuyOrderId });

      const reused = await retry(buyOrderId);
      assert.match(reused.error, /already used by this recovery/);

      const buy = (extra) => ({ side: 'BUY', productId: 'BTC-USDC', status: 'OPEN', filledSize: 0, ...extra });
      ex.orders['wrong-side'] = buy({ side: 'SELL' });
      assert.match((await retry('wrong-side')).error, /a SELL order; only a buy/);

      ex.orders['no-side'] = buy({ side: undefined });
      assert.match((await retry('no-side')).error, /not verifiably a buy/);

      ex.orders['other-asset'] = buy({ productId: 'ETH-USDC' });
      assert.match((await retry('other-asset')).error, /for ETH-USDC, not this fund's BTC-USDC/);

      ex.orders['no-product'] = buy({ productId: '' });
      assert.match((await retry('no-product')).error, /an unreported product/);

      ex.orders['dead'] = buy({ status: 'EXPIRED' });
      assert.match((await retry('dead')).error, /already EXPIRED with no executions/);

      ex.orders['too-big'] = buy({ filledSize: 0.004 });
      assert.match((await retry('too-big')).error, /more than the 0.003 still to recover/);

      // 0.001 executed at 25% reveals a 0.004 order — it would over-recover.
      ex.orders['too-big-open'] = buy({ status: 'PARTIALLY_FILLED', filledSize: 0.001, completionPercentage: 25 });
      assert.match((await retry('too-big-open')).error, /is for 0.004, more than the 0.003/);

      const failing = { ...ex.adapter, getOrder: async () => { throw new Error('timeout'); } };
      const unchecked = await createImporter({ adapter: failing }).retryRecovery({ tradeId, existingBuyOrderId: 'any' });
      assert.match(unchecked.error, /Could not validate replacement buy any: timeout/);
      assert.equal(store.getById(tradeId).status, STATUS.BUY_CANCELLED);
      assert.equal(store.getById(tradeId).buyOrderId, buyOrderId);

      // Gemini reports a USDC fund's order on its USD symbol.
      ex.orders['manual-buy'] = buy({ productId: 'btcusd' });
      const linked = await createImporter({ exchange: 'gemini', adapter: ex.adapter }).retryRecovery({ tradeId, existingBuyOrderId: 'manual-buy' });
      assert.equal(linked.success, true);
      assert.equal(linked.linked, true);
      assert.equal(linked.trade.status, STATUS.BUY_PENDING);
      assert.equal(linked.trade.buyOrderId, 'manual-buy');
      assert.equal(ex.adapter.calls.placeLimitBuy.length, 1, 'linking never places an order');
    });

    it('rejects a Coinbase replacement with a different quote before recording a pending link', async () => {
      const ex = createExchange();
      const { tradeId } = await seedCancelled(ex);
      ex.orders['usd-buy'] = { side: 'BUY', productId: 'BTC-USD', status: 'OPEN', filledSize: 0 };
      const beforeTrade = structuredClone(store.getById(tradeId));
      const beforeDisk = readManualTradesFile();
      const beforeFills = structuredClone(fillLedger.getAllFills());

      const result = await createImporter({ exchange: 'coinbase', adapter: ex.adapter }).retryRecovery({ tradeId, existingBuyOrderId: 'usd-buy' });

      assert.equal(result.success, false);
      assert.match(result.error, /for BTC-USD, not this fund's BTC-USDC/);
      assert.deepEqual(store.getById(tradeId), beforeTrade, 'the invalid order never becomes the pending recovery');
      assert.deepEqual(readManualTradesFile(), beforeDisk, 'the rejected link does not write recovery state');
      assert.deepEqual(fillLedger.getAllFills(), beforeFills);
      assert.equal(ex.adapter.calls.placeLimitBuy.length, 1, 'only the seed recovery was placed');
    });

    it('refuses to link an order another manual trade already owns', async () => {
      const ex = createExchange();
      ex.fills['sell-2'] = [makeFill({ tradeId: 'rec-sell-2', side: 'sell', size: 0.001 })];
      await createImporter({ adapter: ex.adapter }).importSell({ sellOrderId: 'sell-2', existingBuyOrderId: 'owned-buy' });
      ex.orders['owned-buy'] = { side: 'BUY', productId: 'BTC-USDC', status: 'OPEN', filledSize: 0 };
      const { tradeId } = await seedCancelled(ex);
      const result = await createImporter({ adapter: ex.adapter }).retryRecovery({ tradeId, existingBuyOrderId: 'owned-buy' });
      assert.equal(result.success, false);
      assert.match(result.error, /already belongs to manual trade/);
    });

    it('lets only one of two sells racing to link the same replacement claim it', async () => {
      const ex = createExchange();
      ex.fills['sell-2'] = [makeFill({ tradeId: 'rec-sell-2', side: 'sell', size: 0.003 })];
      const { tradeId: first } = await seedCancelled(ex);
      const second = (await createImporter({ adapter: ex.adapter }).importSell({ sellOrderId: 'sell-2', existingBuyOrderId: 'dead-2' })).trade.id;
      ex.orders['dead-2'] = { status: 'CANCELLED', filledSize: 0 };
      ex.fills['dead-2'] = [];
      await createImporter({ adapter: ex.adapter }).checkPendingBuy({ tradeId: second });
      assert.equal(store.getById(second).status, STATUS.BUY_CANCELLED);

      // Different sell locks, but the shared buy's lock orders them (#3621).
      ex.orders['shared-buy'] = { side: 'BUY', productId: 'BTC-USDC', status: 'OPEN', filledSize: 0 };
      /** @type {PromiseWithResolvers<void>} */
      const { promise: gate, resolve: release } = Promise.withResolvers();
      const baseGetOrder = ex.adapter.getOrder;
      let waiting = 0;
      ex.adapter.getOrder = async (id) => { const o = await baseGetOrder(id); waiting++; await gate; return o; };
      const p1 = createImporter({ adapter: ex.adapter }).retryRecovery({ tradeId: first, existingBuyOrderId: 'shared-buy' });
      const p2 = createImporter({ adapter: ex.adapter }).retryRecovery({ tradeId: second, existingBuyOrderId: 'shared-buy' });
      for (let i = 0; i < 5; i++) await tick();
      assert.equal(waiting, 1, 'the second request waits for the buy');
      release();
      const results = await Promise.all([p1, p2]);

      assert.deepEqual(results.map((r) => r.success).sort(), [false, true]);
      assert.match(results.find((r) => !r.success).error, /already belongs to manual trade/);
      assert.equal(store.getAll().filter((t) => t.buyOrderId === 'shared-buy').length, 1);
    });

    it('keeps a filled linked replacement that covers only part of the remainder recoverable', async () => {
      const ex = createExchange();
      const { tradeId } = await seedCancelled(ex);
      ex.orders['small-buy'] = { side: 'BUY', productId: 'BTC-USDC', status: 'OPEN', filledSize: 0 };
      await createImporter({ adapter: ex.adapter }).retryRecovery({ tradeId, existingBuyOrderId: 'small-buy' });

      ex.orders['small-buy'] = { side: 'BUY', status: 'FILLED', completionPercentage: 100, filledSize: 0.001 };
      ex.fills['small-buy'] = [makeFill({ tradeId: 'small-1', price: 95000, size: 0.001 })];
      const checked = await createImporter({ adapter: ex.adapter }).checkPendingBuy({ tradeId });
      assert.equal(checked.success, true);
      assert.equal(checked.remainingSize, 0.002);
      const trade = store.getById(tradeId);
      assert.equal(trade.status, STATUS.BUY_CANCELLED);
      assert.equal(trade.recoveryAttempts[1].outcome, 'filled');

      const retried = await createImporter({ adapter: ex.adapter }).retryRecovery({ tradeId, recoveryBuyPrice: 94000 });
      assert.equal(retried.success, true);
      assert.equal(ex.adapter.calls.placeLimitBuy.at(-1).size, 0.002);
    });

    describe('re-importing a sell that kept filling (#3173)', () => {
      const laterFill = makeFill({ tradeId: 'rec-sell-2', side: 'sell', price: 100000, size: 0.003 });
      const fillBuy = (ex, buyOrderId, tradeId, size) => {
        ex.orders[buyOrderId] = { status: 'FILLED', completionPercentage: 100, filledSize: size };
        ex.fills[buyOrderId] = [makeFill({ tradeId, price: 95000, size })];
      };
      const importSell = (ex) => createImporter({ adapter: ex.adapter }).importSell({ sellOrderId: 'sell-1', recoveryBuyPrice: '95000' });
      const check = (ex, tradeId) => createImporter({ adapter: ex.adapter }).checkPendingBuy({ tradeId });

      /** Recover the rest through Retry and expect one order for exactly that. */
      const recoverRest = async (ex, tradeId) => {
        assert.equal(store.getById(tradeId).status, STATUS.BUY_CANCELLED);
        assert.equal(ex.adapter.calls.placeLimitBuy.length, 1, 'the remainder is never bought without Retry');
        const retried = await createImporter({ adapter: ex.adapter }).retryRecovery({ tradeId, recoveryBuyPrice: 94000 });
        assert.equal(retried.success, true);
        assert.equal(ex.adapter.calls.placeLimitBuy.length, 2);
        assert.equal(ex.adapter.calls.placeLimitBuy[1].size, 0.003);
        fillBuy(ex, retried.trade.buyOrderId, 'grow-buy-2', 0.003);
        const done = await check(ex, tradeId);
        assert.equal(done.trade.status, STATUS.COMPLETED);
        assert.equal(done.trade.buySize, 0.006);
        assert.equal(fillLedger.getDerivedRealizedPnL().unpairedSellQty, 0);
      };

      it('refreshes the sell beside a live recovery and leaves the rest retryable once it fills', async () => {
        const ex = createExchange();
        const { trade } = await importSell(ex);
        ex.fills['sell-1'] = [...sellFills, laterFill];
        const again = await importSell(ex);
        assert.equal(again.success, true);
        assert.equal(again.trade.sellSize, 0.006);
        assert.equal(again.trade.sellQuoteAmount, 600);
        assert.deepEqual(again.trade.sellFillTradeIds, ['rec-sell-1', 'rec-sell-2']);
        assert.equal(again.trade.status, STATUS.BUY_PENDING);
        const early = await createImporter({ adapter: ex.adapter }).retryRecovery({ tradeId: trade.id, recoveryBuyPrice: 94000 });
        assert.match(early.error, /still active/);

        fillBuy(ex, trade.buyOrderId, 'grow-buy-1', 0.003);
        const checked = await check(ex, trade.id);
        assert.equal(checked.success, true);
        assert.equal(checked.remainingSize, 0.003);
        await recoverRest(ex, trade.id);
      });

      it('reopens a completed recovery when the sell turns out larger', async () => {
        const ex = createExchange();
        const { trade } = await importSell(ex);
        fillBuy(ex, trade.buyOrderId, 'grow-buy-1', 0.003);
        assert.equal((await check(ex, trade.id)).trade.status, STATUS.COMPLETED);

        assert.equal((await importSell(ex)).trade.status, STATUS.COMPLETED, 'an unchanged sell stays completed');
        ex.fills['sell-1'] = [...sellFills, laterFill];
        const again = await importSell(ex);
        assert.equal(again.trade.sellSize, 0.006);
        assert.equal(again.trade.buyFilledAt, null);
        assert.match(again.trade.lastCheck.message, /0\.003 still to recover/);
        reloadStore();
        await recoverRest(ex, trade.id);
      });

      it('records only what an oversized linked buy recovered, so later growth is bought in full (#3673)', async () => {
        const ex = createExchange();
        const linkSell = () => createImporter({ adapter: ex.adapter }).importSell({ sellOrderId: 'sell-1', existingBuyOrderId: 'linked-1' });
        ex.orders['linked-1'] = { status: 'OPEN', completionPercentage: 0, filledSize: 0 };
        const { trade } = await linkSell();
        fillBuy(ex, 'linked-1', 'over-buy-1', 0.005);

        const settled = (await check(ex, trade.id)).trade;
        assert.equal(settled.status, STATUS.COMPLETED);
        assert.equal(settled.buySize, 0.003);
        assert.equal(settled.recoveryAttempts[0].filledSize, 0.003);
        assert.ok(Math.abs(settled.recoveryAttempts[0].filledQuote - 285) < 1e-9);
        assert.ok(Math.abs(settled.buyPrice - 95000) < 1e-6);

        ex.fills['sell-1'] = [...sellFills, makeFill({ tradeId: 'over-sell-2', side: 'sell', price: 100000, size: 0.001 })];
        const again = await linkSell();
        assert.equal(again.trade.status, STATUS.BUY_CANCELLED);
        assert.match(again.trade.lastCheck.message, /0\.001 still to recover/);
        reloadStore();

        const retried = await createImporter({ adapter: ex.adapter }).retryRecovery({ tradeId: trade.id, recoveryBuyPrice: 94000 });
        assert.equal(retried.success, true);
        assert.equal(ex.adapter.calls.placeLimitBuy[0].size, 0.001);
        fillBuy(ex, retried.trade.buyOrderId, 'over-buy-2', 0.001);
        const done = await check(ex, trade.id);

        assert.equal(done.trade.status, STATUS.COMPLETED);
        assert.equal(done.trade.buySize, 0.004);
        assert.deepEqual(fillLedger.getFillsForOrder('linked-1')[0].consumedBy, { 'sell-1': 0.003 });
        const pnl = fillLedger.getDerivedRealizedPnL();
        assert.equal(pnl.unpairedSellQty, 0);
        assert.ok(Math.abs(pnl.heldOpenAssetQty - 0.002) < 1e-9);
      });

      it('never shrinks the recorded sell, and completes a placed buy left short only by increment dust', async () => {
        const ex = createExchange();
        ex.fills['sell-1'] = [...sellFills, laterFill];
        const { trade } = await importSell(ex);
        ex.fills['sell-1'] = sellFills;
        assert.equal((await importSell(ex)).trade.sellSize, 0.006);
        fillBuy(ex, trade.buyOrderId, 'grow-buy-1', 0.00599);
        assert.equal((await check(ex, trade.id)).trade.status, STATUS.COMPLETED);
      });

      it('leaves a dismissed record as the operator left it', () => {
        const trade = store.addManualSell({ sellOrderId: 'gone', sellPrice: 1, sellSize: 1, sellQuoteAmount: 1, sellTimestamp: 1, sellFillTradeIds: ['a'] });
        trade.status = STATUS.DISMISSED;
        store.addManualSell({ sellOrderId: 'gone', sellPrice: 1, sellSize: 2, sellQuoteAmount: 2, sellTimestamp: 1, sellFillTradeIds: ['a', 'b'] });
        assert.equal(store.getById(trade.id).sellSize, 1);
        assert.equal(store.getById(trade.id).status, STATUS.DISMISSED);
      });
    });

    it('keeps a filled order pending while its executions are not fully visible', async () => {
      const ex = createExchange();
      const imported = await createImporter({ adapter: ex.adapter }).importSell({ sellOrderId: 'sell-1', recoveryBuyPrice: '95000' });
      const { id: tradeId, buyOrderId } = imported.trade;
      ex.orders[buyOrderId] = { status: 'FILLED', completionPercentage: 100, filledSize: 0.003 };
      ex.fills[buyOrderId] = [makeFill({ tradeId: 'vis-1', price: 95000, size: 0.001 })];

      const checked = await createImporter({ adapter: ex.adapter }).checkPendingBuy({ tradeId });
      assert.equal(checked.success, false);
      assert.match(checked.error, /only 0.001 is visible/);
      assert.equal(store.getById(tradeId).status, STATUS.BUY_PENDING);
      assert.equal(fillLedger.getFillsForOrder(buyOrderId).length, 0);
    });

    it('validates retry input before touching the store or exchange', async () => {
      const ex = createExchange();
      const { tradeId } = await seedCancelled(ex);
      const importer = createImporter({ adapter: ex.adapter });
      const getOrderCalls = ex.adapter.calls.getOrder.length;
      assert.match((await importer.retryRecovery({ tradeId })).error, /exactly one/);
      assert.match((await importer.retryRecovery({ tradeId, recoveryBuyPrice: 1, existingBuyOrderId: 'x' })).error, /exactly one/);
      for (const recoveryBuyPrice of ['abc', -1, true, [100], '0x10']) {
        assert.equal((await importer.retryRecovery({ tradeId, recoveryBuyPrice })).error, 'Invalid recoveryBuyPrice');
      }
      assert.match((await importer.retryRecovery({ tradeId, recoveryBuyPrice: 100, existingBuyOrderId: '' })).error, /existingBuyOrderId/);
      for (const invalidTradeId of ['   ', 1]) {
        assert.match((await importer.checkPendingBuy({ tradeId: invalidTradeId })).error, /tradeId/);
      }
      assert.match((await importer.retryRecovery({ tradeId: 'nope', recoveryBuyPrice: 1 })).error, /not found/);
      assert.equal(ex.adapter.calls.getOrder.length, getOrderCalls);
      assert.equal(ex.adapter.calls.placeLimitBuy.length, 1);
    });

    it('re-linking the same order through importSell does not reopen a settled attempt', async () => {
      const ex = createExchange();
      await createImporter({ adapter: ex.adapter }).importSell({ sellOrderId: 'sell-1', existingBuyOrderId: 'linked-1' });
      ex.orders['linked-1'] = { status: 'CANCELLED', filledSize: 0 };
      ex.fills['linked-1'] = [];
      const tradeId = store.getAll()[0].id;
      await createImporter({ adapter: ex.adapter }).checkPendingBuy({ tradeId });
      assert.equal(store.getById(tradeId).status, STATUS.BUY_CANCELLED);

      const replay = await createImporter({ adapter: ex.adapter }).importSell({ sellOrderId: 'sell-1', existingBuyOrderId: 'linked-1' });
      assert.equal(replay.success, true);
      assert.equal(replay.trade.status, STATUS.BUY_CANCELLED);
      assert.equal(replay.trade.recoveryAttempts.length, 1);
    });

    it('upgrades a pre-#1034 pending record on load so it can be settled and retried', async () => {
      const dir = fundPaths.resolveFundDataDir(EXCHANGE, PAIR);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'manual-trades.json'), JSON.stringify({
        trades: [{
          id: 'legacy-1', sellOrderId: 'sell-1', sellPrice: 100000, sellSize: 0.003, sellQuoteAmount: 300,
          sellTimestamp: 1, sellFillTradeIds: ['rec-sell-1'], buyOrderId: 'old-buy', buyPrice: 95000, buySize: 0.003,
          buyPlacedAt: 2, buyFilledAt: null, buyFillTradeIds: [], status: 'buy_pending', tradeType: 'sell_first',
          bodyId: null, note: '', createdAt: 1, updatedAt: 2,
        }],
        dismissedFillOrderIds: [],
      }));
      reloadStore();
      assert.deepEqual(store.getById('legacy-1').recoveryAttempts.map((a) => [a.orderId, a.kind, a.outcome]), [['old-buy', 'placed', null]]);

      const ex = createExchange();
      ex.orders['old-buy'] = { status: 'EXPIRED', filledSize: 0 };
      const checked = await createImporter({ adapter: ex.adapter }).checkPendingBuy({ tradeId: 'legacy-1' });
      assert.equal(checked.cancelled, true);
      const retried = await createImporter({ adapter: ex.adapter }).retryRecovery({ tradeId: 'legacy-1', recoveryBuyPrice: 94000 });
      assert.equal(retried.success, true);
      assert.equal(ex.adapter.calls.placeLimitBuy[0].size, 0.003);
    });
  });

  // -----------------------------------------------------------------------
  // importBuy
  // -----------------------------------------------------------------------
  describe('importBuy', () => {
    const buyFills = [
      makeFill({ tradeId: 'imp-buy-1', side: 'buy', price: 90000, size: 0.002, commission: 0.5, totalCommission: 0.5 }),
      makeFill({ tradeId: 'imp-buy-2', side: 'buy', price: 92000, size: 0.001, commission: 0.25, totalCommission: 0.25, tradeTime: '2026-09-01T13:00:00.000Z' }),
    ];

    it('refuses a converted DCA buy before fetching fills or changing its body', async () => {
      const buyOrderId = 'buy-1';
      const { createNewBody } = require('../src/regime/celestial-hierarchy');
      const body = { ...createNewBody({ assetQty: 0.003, costBasis: 272.75, avgPrice: 272.75 / 0.003 }, buyOrderId), id: 'converted-body' };
      const { saveFundRegimeState, createInitialRegimePositionState, createInitialRegimeState } = require('../src/regime/regime-state-store');
      saveFundRegimeState(EXCHANGE, PAIR, {
        position: { ...createInitialRegimePositionState(), celestialBodies: [body] }, regime: createInitialRegimeState(),
      });
      fillLedger.ingestFill({ tradeId: 'dca-convert-buy-buy-1', orderId: buyOrderId,
        side: 'buy', price: 272 / 0.003, size: 0.003, netFee: 0.75 });
      fillLedger.annotateFillsByOrderId(buyOrderId, { bodyId: body.id, isBodyOwned: true });
      fillLedger.persist();
      const ledgerPath = path.join(fundPaths.resolveFundDataDir(EXCHANGE, PAIR), 'fill-ledger.json');
      const savedLedger = fs.readFileSync(ledgerPath, 'utf8');
      const savedState = readRegimeStateFile();
      const adapter = createFakeAdapter({ fillsByOrder: { [buyOrderId]: buyFills } });

      const result = await createImporter({
        adapter,
        injectBody: async () => assert.fail('must not create a duplicate body'),
        extendBody: async () => assert.fail('must not extend the converted body'),
      }).importBuy({ buyOrderId });

      assert.deepEqual(result, { success: false, error: 'Order buy-1 was already imported by Convert DCA.' });
      assert.deepEqual(adapter.calls.getOrderFills, []);
      assert.deepEqual(adapter.calls.getOrder, []);
      assert.deepEqual(fillLedger.getAllFills().map(({ tradeId }) => tradeId), ['dca-convert-buy-buy-1']);
      assert.equal(fs.readFileSync(ledgerPath, 'utf8'), savedLedger);
      assert.deepEqual(readRegimeStateFile(), savedState);
      assert.deepEqual(store.getAll(), []);
    });

    it('persists the new body to regime-state.json when no engine is running', async () => {
      const adapter = createFakeAdapter({ fillsByOrder: { 'buy-1': buyFills } });
      const result = await createImporter({ adapter, injectBody: null }).importBuy({
        buyOrderId: 'buy-1',
        createBody: true,
      });

      assert.equal(result.success, true);

      const saved = readRegimeStateFile();
      assert.ok(saved, 'regime-state.json was written');
      const bodies = saved.position.celestialBodies;
      assert.equal(bodies.length, 1);
      const body = bodies[0];
      assert.equal(body.assetQty, 0.003);
      // Cost basis includes fees: 90000*0.002 + 92000*0.001 + 0.75
      assert.ok(Math.abs(body.costBasis - (180 + 92 + 0.75)) < 1e-9);
      assert.equal(body.sourceOrderIds[0], 'buy-1');
      // Dated by its fills: an old trade imported today uses no room of today's Daily Buy Limit.
      assert.equal(body.buyOrders[0].filledAt, Math.max(...buyFills.map((fill) => Date.parse(fill.tradeTime))));
      // A freshly imported body has no take-profit yet — the engine places it.
      assert.equal(body.tpOrderId, null);
      assert.equal(body.assetOnOrder, 0);

      // The store links the trade to the body it will be closed by.
      assert.equal(result.trade.status, STATUS.TP_PENDING);
      assert.equal(result.trade.bodyId, body.id);

      // Buy rows are stamped as body-owned so the engine's TP accounting
      // can attribute them, and remain unpaired (this position is OPEN).
      const rows = fillLedger.getFillsForOrder('buy-1');
      assert.equal(rows.length, 2);
      for (const row of rows) {
        assert.equal(row.bodyId, body.id);
        assert.equal(row.isBodyOwned, true);
        assert.equal(row.bodyTier, body.tier);
        assert.equal(row.sellOrderId, undefined);
      }
    });

    it('imports, extends and resumes live bodies on disk while the fund is running in dry-run mode', async () => {
      const { registerRegimeIpcHandlers } = require('../src/ipc/regime-ipc-handlers');
      const { IPC_CHANNELS } = require('../src/ipc/ipc-protocol');
      const { createNewBody } = require('../src/regime/celestial-hierarchy');
      const paperBody = createNewBody({ assetQty: 0.001, costBasis: 100, avgPrice: 100000 }, 'paper-buy');
      const paperBodies = [paperBody];
      const paperBefore = structuredClone(paperBodies);
      const fillsByOrder = { 'buy-1': buyFills.slice(0, 1), 'buy-2': [makeFill({ tradeId: 'resume-buy' })] };
      const adapter = createFakeAdapter({ fillsByOrder });
      const engine = {
        isDryRun: true,
        injectBody: async (body) => {
          paperBodies.push(body);
          return { success: true, tpPlaced: true };
        },
        extendBody: async () => assert.fail('the paper engine must not extend a live body'),
      };
      const handlers = new Map();
      const key = `${EXCHANGE}/${PAIR}`;
      registerRegimeIpcHandlers({ onRequest: (channel, handler) => handlers.set(channel, handler) }, {
        resolvePair: (_exchange, pair) => pair,
        fundKey: (exchange, pair) => `${exchange}/${pair}`,
        regimeEngines: new Map([[key, engine]]),
        stoppedFundWrites: { run: async (_exchange, _pair, _action, write) => write() },
        getAdapter: () => adapter,
        getActiveLedger: () => fillLedger,
        getManualTradeStore: () => store,
        getFundConfig: () => ({ productId: PAIR, dryRun: true }),
        createManualTradeImporter: require('../src/ledger/manual-trade-import').createManualTradeImporter,
        logger: silentLogger,
      });
      const call = (channel, payload) => handlers.get(channel)(payload, EXCHANGE, PAIR);
      const buy = { buyOrderId: 'buy-1', createBody: true };
      const first = await call(IPC_CHANNELS.REGIME_MANUAL_TRADE_BUY, buy);
      assert.equal(first.success, true, first.error);
      const bodyId = first.trade.bodyId;
      assert.equal(first.trade.status, STATUS.TP_PENDING);
      assert.deepEqual(readRegimeStateFile().position.celestialBodies.map((body) => body.id), [bodyId]);

      fillsByOrder['buy-1'] = buyFills;
      const extended = await call(IPC_CHANNELS.REGIME_MANUAL_TRADE_BUY, buy);
      assert.equal(extended.success, true, extended.error);
      assert.equal(extended.trade.bodyId, bodyId);
      assert.equal(readRegimeStateFile().position.celestialBodies[0].assetQty, 0.003);
      assert.equal(fillLedger.getFillsForOrder('buy-1').length, 2);
      assert.ok(fillLedger.getFillsForOrder('buy-1').every((fill) => fill.bodyId === bodyId && fill.isBodyOwned));

      const interrupted = createImporter({
        adapter,
        injectBody: async () => { throw new Error('interrupted publication'); },
      });
      await assert.rejects(interrupted.importBuy({ buyOrderId: 'buy-2' }), /interrupted publication/);
      const pending = store.getAll().find((trade) => trade.buyOrderId === 'buy-2');
      assert.equal(pending.bodyIntent.phase, 'pending');
      const resumed = await call(IPC_CHANNELS.REGIME_MANUAL_TRADE_RESUME, { tradeId: pending.id });
      assert.equal(resumed.success, true, resumed.error);
      assert.equal(resumed.trade.status, STATUS.TP_PENDING);
      assert.equal(resumed.trade.bodyIntent.phase, 'committed');
      assert.equal(resumed.trade.bodyId, pending.bodyIntent.bodyId);
      const saved = readRegimeStateFile().position.celestialBodies;
      assert.deepEqual(saved.map((body) => body.id), [bodyId, resumed.trade.bodyId]);
      assert.ok(saved.every((body) => body.tpOrderId === null));
      assert.deepEqual(paperBodies, paperBefore);
    });

    it('injects the body into a running engine instead of writing state to disk', async () => {
      const injected = [];
      const adapter = createFakeAdapter({ fillsByOrder: { 'buy-1': buyFills } });
      const result = await createImporter({
        adapter,
        injectBody: async (body) => {
          injected.push(body);
          return { tpPlaced: true };
        },
      }).importBuy({ buyOrderId: 'buy-1', createBody: true });

      assert.equal(result.success, true);
      assert.equal(injected.length, 1);
      assert.equal(injected[0].assetQty, 0.003);
      assert.equal(readRegimeStateFile(), null);
      assert.equal(result.trade.bodyId, injected[0].id);
    });

    it('skips body creation when createBody is false', async () => {
      const adapter = createFakeAdapter({ fillsByOrder: { 'buy-1': buyFills } });
      const result = await createImporter({ adapter }).importBuy({
        buyOrderId: 'buy-1',
        createBody: false,
      });

      assert.equal(result.success, true);
      assert.equal(result.trade.status, STATUS.BUY_RECORDED);
      assert.equal(result.trade.bodyId, null);
      assert.equal(readRegimeStateFile(), null);
      assert.equal(fillLedger.getFillsForOrder('buy-1')[0].bodyId, undefined);
    });

    it('is idempotent on a duplicate import of the same buy order', async () => {
      const adapter = createFakeAdapter({ fillsByOrder: { 'buy-1': buyFills } });
      const importer = createImporter({ adapter });

      const first = await importer.importBuy({ buyOrderId: 'buy-1', createBody: false });
      const second = await importer.importBuy({ buyOrderId: 'buy-1', createBody: false });

      assert.equal(second.trade.id, first.trade.id);
      assert.equal(store.getAll().length, 1);
      assert.equal(fillLedger.getFillCount(), 2);
    });

    // Issue #691: addManualBuy is idempotent at the STORE layer, but a retry
    // (IPC timeout, or injectBody throwing after the ledger/store writes) that
    // reached body creation would create a SECOND body for the same fill and
    // place a second live TP sell against it. A retried createBody:true import
    // must create/inject exactly one body.
    it('creates and injects exactly one body across a retried import (createBody:true, engine running)', async () => {
      const injected = [];
      const adapter = createFakeAdapter({ fillsByOrder: { 'buy-1': buyFills } });
      const importer = createImporter({
        adapter,
        injectBody: async (body) => {
          injected.push(body);
          return { tpPlaced: true };
        },
      });

      const first = await importer.importBuy({ buyOrderId: 'buy-1', createBody: true });
      const second = await importer.importBuy({ buyOrderId: 'buy-1', createBody: true });

      assert.equal(first.success, true);
      assert.equal(second.success, true);
      assert.equal(injected.length, 1, 'injectBody must be called exactly once across the retry');
      assert.equal(second.trade.bodyId, first.trade.bodyId);
      assert.equal(second.trade.bodyId, injected[0].id);
      assert.equal(second.alreadyImported, true);
      assert.equal(store.getAll().length, 1);
    });

    it('excludes a base-asset fee from body cost basis on create and extend (#2979)', async () => {
      const baseFee = (tradeId, size, price) => makeFill({ tradeId, side: 'buy', price, size,
        commission: 0.00001, totalCommission: 0.00001, commissionAsset: 'BTC' });
      const first = baseFee('base-fee-1', 0.002, 90000);
      const second = baseFee('base-fee-2', 0.001, 92000);
      const fillsByOrder = { 'buy-1': [first] };
      const bodies = [];
      const extendCalls = [];
      const importer = createImporter({
        adapter: createFakeAdapter({ fillsByOrder }),
        injectBody: async (body) => { bodies.push(body); return { tpPlaced: true }; },
        extendBody: (bodyId, totals) => {
          extendCalls.push(totals);
          bodies[0].costBasis = totals.costBasis;
          return { success: true, bodyId, tier: bodies[0].tier };
        },
      });

      assert.equal((await importer.importBuy({ buyOrderId: 'buy-1', createBody: true })).success, true);
      assert.ok(Math.abs(bodies[0].costBasis - 180) < 1e-9, `created cost basis ${bodies[0].costBasis} must be notional only`);

      fillsByOrder['buy-1'] = [first, second];
      assert.equal((await importer.importBuy({ buyOrderId: 'buy-1', createBody: true })).extended, true);
      assert.ok(Math.abs(extendCalls[0].costBasis - (180 + 92)) < 1e-9, `extended cost basis ${extendCalls[0].costBasis} must be notional only`);
    });

    // Issue #726: the top-of-function retry guard only checks whether a body
    // already exists for this buyOrderId — it never asks whether MORE of the
    // order has filled since. If the order was still filling when first
    // imported (body sized to the earlier partial fill set), a later retry
    // must extend the existing body with the newly-arrived fills instead of
    // treating them as already handled and dropping them.
    it('extends the existing body with fills that arrived since it was created, instead of dropping them (engine running)', async () => {
      const bodies = [];
      const extendCalls = [];
      const fillsByOrder = { 'buy-1': [buyFills[0]] }; // only the first fill known at first import
      const adapter = createFakeAdapter({ fillsByOrder });
      const importer = createImporter({
        adapter,
        injectBody: async (body) => {
          bodies.push(body);
          return { tpPlaced: true };
        },
        extendBody: (bodyId, totals, buyOrderId) => {
          extendCalls.push({ bodyId, totals, buyOrderId });
          const body = bodies.find((b) => b.id === bodyId);
          if (!body) return { success: false, error: 'Body not found' };
          // Converges the body to the FULL totals passed in — the real
          // extendBody's contract (issue #726, codex round 3): the caller
          // now passes the buy order's complete current totals, not a
          // delta, precisely so a retry can't double-count an
          // already-applied portion.
          body.assetQty = totals.assetQty;
          body.costBasis = totals.costBasis;
          return { success: true, bodyId, tier: body.tier };
        },
      });

      const first = await importer.importBuy({ buyOrderId: 'buy-1', createBody: true });
      assert.equal(first.success, true);
      assert.equal(bodies.length, 1);
      assert.equal(bodies[0].assetQty, buyFills[0].size);

      // More of the order filled since the first import.
      fillsByOrder['buy-1'] = buyFills;

      const second = await importer.importBuy({ buyOrderId: 'buy-1', createBody: true });

      assert.equal(second.success, true);
      assert.equal(second.alreadyImported, true);
      assert.equal(second.extended, true);
      assert.equal(bodies.length, 1, 'no second body was ever created');
      assert.equal(extendCalls.length, 1, 'extendBody must be called exactly once');
      assert.equal(extendCalls[0].bodyId, first.trade.bodyId);
      // extendBody now receives the FULL current total for buy-1 (both
      // fills), not just the delta — the fix for a round-3 review finding
      // where a delta-only idempotency check could double-count an
      // already-applied portion across a compounding retry.
      assert.ok(
        Math.abs(extendCalls[0].totals.assetQty - (buyFills[0].size + buyFills[1].size)) < 1e-9,
        'extendBody must receive the FULL current total, not just the new fill'
      );
      // costBasis must include BOTH fills' fees (0.5 + 0.25), not just
      // notional — a bug caught by review where extraFees read raw-fill
      // field names off already-ingested ledger rows and silently read
      // undefined, dropping the fee from cost basis on every extension.
      const expectedFullCostBasis = (buyFills[0].price * buyFills[0].size + buyFills[0].commission)
        + (buyFills[1].price * buyFills[1].size + buyFills[1].commission);
      assert.ok(
        Math.abs(extendCalls[0].totals.costBasis - expectedFullCostBasis) < 1e-9,
        'the full total cost basis must include both fills\' fees'
      );
      assert.equal(extendCalls[0].totals.filledAt, Date.parse(buyFills[1].tradeTime), 'the added part is dated by the latest fill');
      assert.ok(Math.abs(bodies[0].assetQty - (buyFills[0].size + buyFills[1].size)) < 1e-9, 'the body grew to include the new fill');
      // Both fill rows — old and new — must be linked to the body, not left
      // dangling (the whole point of this fix: no unmanaged, unlinked asset).
      const rows = fillLedger.getFillsForOrder('buy-1');
      assert.equal(rows.length, 2);
      for (const row of rows) {
        assert.equal(row.bodyId, second.trade.bodyId);
        assert.equal(row.isBodyOwned, true);
      }
      // The trade record's own buy totals are refreshed to the FULL current
      // fill set, not left stuck at the partial amount known at creation.
      assert.equal(second.trade.buySize, buyFills[0].size + buyFills[1].size);
      assert.deepEqual(second.trade.buyFillTradeIds.slice().sort(), [buyFills[0].tradeId, buyFills[1].tradeId].sort());
    });

    // Issue #726 follow-up (self-review): a Collapse-All merge re-stamps a
    // buy order's ledger rows onto the SURVIVOR body's id
    // (regime-engine.js's mergeBodies path) without ever updating this trade
    // record's bodyId — so trade.bodyId can be stale relative to the
    // ledger's own bodyId after a merge. The extend logic must treat the
    // ledger's own bodyId as authoritative, never re-stamp already-linked
    // rows back onto the stale pre-merge id, and extend the CURRENT
    // (merged) body instead of a defunct one.
    it('uses the ledger\'s current bodyId, not the trade record\'s stale one, after a Collapse-All merge', async () => {
      const bodies = [{ id: 'body-merged', assetQty: 0.05, costBasis: 4500 }];
      const extendCalls = [];
      const fillsByOrder = { 'buy-1': [buyFills[0]] };
      const adapter = createFakeAdapter({ fillsByOrder });
      const importer = createImporter({
        adapter,
        injectBody: async (body) => {
          bodies.push(body);
          return { tpPlaced: true };
        },
        extendBody: (bodyId, totals, buyOrderId) => {
          extendCalls.push({ bodyId, totals });
          const body = bodies.find((b) => b.id === bodyId);
          if (!body) return { success: false, error: 'Body not found' };
          // Mirrors the real extendBody's shortfall computation (issue #726,
          // codex round 3): only add what THIS buyOrderId isn't already
          // recorded for, so 'body-merged''s pre-existing, unrelated
          // 0.05/4500 from other sources is never touched or double-counted.
          body.buyOrders = body.buyOrders || [];
          const recorded = body.buyOrders.filter((bo) => bo.orderId === buyOrderId)
            .reduce((acc, bo) => ({ qty: acc.qty + bo.assetQty, cost: acc.cost + bo.sizeUsdc }), { qty: 0, cost: 0 });
          const shortfallQty = totals.assetQty - recorded.qty;
          if (shortfallQty <= 0.00000001) return { success: true, bodyId, tier: body.tier, alreadyApplied: true };
          const shortfallCost = totals.costBasis - recorded.cost;
          body.assetQty += shortfallQty;
          body.costBasis += shortfallCost;
          body.buyOrders.push({ orderId: buyOrderId, assetQty: shortfallQty, sizeUsdc: shortfallCost });
          return { success: true, bodyId, tier: body.tier };
        },
      });

      const first = await importer.importBuy({ buyOrderId: 'buy-1', createBody: true });
      assert.equal(first.success, true);
      const originalBodyId = first.trade.bodyId;
      assert.notEqual(originalBodyId, 'body-merged');

      // Simulate an operator Collapse-All merge absorbing the manually
      // imported body into 'body-merged' — this is exactly what
      // regime-engine's mergeBodies path does to the ledger, independent of
      // the manual-trade store record.
      fillLedger.annotateFillsByOrderId('buy-1', { bodyId: 'body-merged', bodyTier: 'planet' });
      fillLedger.persist();

      // More of the order filled since, and the trade record still points
      // at the pre-merge (now-defunct) body id.
      fillsByOrder['buy-1'] = buyFills;

      const second = await importer.importBuy({ buyOrderId: 'buy-1', createBody: true });

      assert.equal(second.success, true);
      assert.equal(second.extended, true);
      assert.equal(extendCalls.length, 1);
      assert.equal(extendCalls[0].bodyId, 'body-merged', 'must extend the CURRENT (merged) body, not the stale pre-merge id');

      // The pre-existing, already-linked fill row must still read
      // 'body-merged' — never reverted to the stale trade.bodyId.
      const rows = fillLedger.getFillsForOrder('buy-1');
      assert.equal(rows.length, 2);
      for (const row of rows) {
        assert.equal(row.bodyId, 'body-merged', 'no row may be re-stamped onto the defunct pre-merge body id');
      }

      // The trade record itself is kept in sync with the merge too.
      assert.equal(second.trade.bodyId, 'body-merged');
      assert.equal(second.trade.buySize, buyFills[0].size + buyFills[1].size);
    });

    // Codex delta review (round 4): a ledger row's bodyId is NOT a durable
    // "already reconciled" signal on its own — placeBodyTp's TP-placement
    // annotation, the startup re-annotator, and Collapse-All's re-stamp
    // (regime-engine.js) all blanket-stamp bodyId onto EVERY row for an
    // orderId once a body exists for it, including a fill that arrived
    // AFTER the body's assetQty was last actually grown (a slow out-of-band
    // ingest, e.g. sync-fills). The OLD "unlinked ledger rows" gate would
    // have taken the fast path here and hidden the gap for good. The gate
    // must instead be trade.buySize (refreshed only on a CONFIRMED
    // reconciliation) vs the ledger's current full fill total.
    it('detects growth even when every ledger row already carries a bodyId from an unrelated process', async () => {
      const bodies = [];
      const fillsByOrder = { 'buy-1': [buyFills[0]] };
      const adapter = createFakeAdapter({ fillsByOrder });
      const importer = createImporter({
        adapter,
        injectBody: async (body) => {
          bodies.push(body);
          return { tpPlaced: true };
        },
        extendBody: (bodyId, totals) => {
          const body = bodies.find((b) => b.id === bodyId);
          if (!body) return { success: false, error: 'Body not found' };
          body.assetQty = totals.assetQty;
          body.costBasis = totals.costBasis;
          return { success: true, bodyId, tier: body.tier };
        },
      });

      const first = await importer.importBuy({ buyOrderId: 'buy-1', createBody: true });
      assert.equal(first.success, true);
      const bodyId = first.trade.bodyId;
      assert.equal(bodies[0].assetQty, buyFills[0].size);

      // Simulate the second fill arriving out-of-band (e.g. a sync-fills
      // sweep) — ingested directly into the ledger, NOT through this
      // importer's own ingestAdapterFills.
      fillLedger.ingestFill({
        tradeId: buyFills[1].tradeId,
        orderId: 'buy-1',
        side: 'buy',
        price: buyFills[1].price,
        size: buyFills[1].size,
        totalCommission: buyFills[1].commission,
        commission: buyFills[1].commission,
        rebate: 0,
        tradeTime: buyFills[1].tradeTime,
      }, null, { skipPersist: true, cycleId: null });

      // Simulate an UNRELATED process blanket-stamping bodyId onto EVERY
      // row for this order — including the new one above — without the
      // body ever actually absorbing it.
      fillLedger.annotateFillsByOrderId('buy-1', { bodyId, isBodyOwned: true, isSatellite: true });
      fillLedger.persist();
      assert.equal(bodies[0].assetQty, buyFills[0].size, 'the body has NOT actually absorbed the new fill yet, despite the row now carrying a bodyId');

      fillsByOrder['buy-1'] = buyFills; // this call's own ingest is a no-op (tradeId already present)

      const second = await importer.importBuy({ buyOrderId: 'buy-1', createBody: true });

      assert.equal(second.success, true);
      assert.equal(second.extended, true, 'the gap must still be detected despite every row already carrying a bodyId');
      assert.ok(Math.abs(bodies[0].assetQty - (buyFills[0].size + buyFills[1].size)) < 1e-9);
      assert.equal(second.trade.buySize, buyFills[0].size + buyFills[1].size);
    });

    // Codex delta review (round 4): createNewBody's cost basis used to sum
    // GROSS adapter commission from raw buyFills, while the extend path
    // sums `quoteAmount + netFee` (net of rebate) from ledger rows. A
    // rebated first fill would then make a later shortfall computation
    // (`totals.costBasis - recorded.cost`) absorb that gross/net mismatch —
    // both sides must use the identical, net-of-rebate convention.
    it('uses net-of-rebate fee consistently between body creation and extend', async () => {
      const rebatedFill = makeFill({ tradeId: 'imp-buy-rebate', side: 'buy', price: 90000, size: 0.002, commission: 0.5, totalCommission: 0.5, rebate: 0.1 });
      const secondFill = makeFill({ tradeId: 'imp-buy-second', side: 'buy', price: 92000, size: 0.001, commission: 0.25, totalCommission: 0.25, rebate: 0 });
      const fillsByOrder = { 'buy-1': [rebatedFill] };
      const adapter = createFakeAdapter({ fillsByOrder });
      const importer = createImporter({ adapter, injectBody: null });

      const first = await importer.importBuy({ buyOrderId: 'buy-1', createBody: true });
      assert.equal(first.success, true);
      const netFee0 = rebatedFill.commission - rebatedFill.rebate; // 0.4, not the gross 0.5
      const expectedFirstCostBasis = rebatedFill.price * rebatedFill.size + netFee0;
      const firstSaved = readRegimeStateFile();
      assert.ok(
        Math.abs(firstSaved.position.celestialBodies[0].costBasis - expectedFirstCostBasis) < 1e-9,
        'body creation must use NET (rebate-adjusted) fee, not gross commission'
      );

      fillsByOrder['buy-1'] = [rebatedFill, secondFill];
      const second = await importer.importBuy({ buyOrderId: 'buy-1', createBody: true });
      assert.equal(second.success, true);
      assert.equal(second.extended, true);

      const expectedSecondCostBasis = expectedFirstCostBasis + (secondFill.price * secondFill.size + secondFill.commission);
      const saved = readRegimeStateFile();
      assert.ok(
        Math.abs(saved.position.celestialBodies[0].costBasis - expectedSecondCostBasis) < 1e-9,
        'the shortfall must not be corrupted by a gross/net fee mismatch between the two fills'
      );
      assert.ok(saved.position.celestialBodies[0].costBasis > 0, 'costBasis must never go negative from the convention mismatch');
    });

    // Codex delta review (round 4): extendPersistedBody has no
    // adapter/executor to safely cancel a resting TP with — a persisted
    // body CAN already carry a real tpOrderId (placed while the engine was
    // running, before it was stopped). It must flag needsTpReprice for the
    // engine's startup reprice pass instead of touching that live order.
    it('flags needsTpReprice instead of touching a persisted body\'s existing tpOrderId (engine not running)', async () => {
      const fillsByOrder = { 'buy-1': [buyFills[0]] };
      const adapter = createFakeAdapter({ fillsByOrder });
      const importer = createImporter({ adapter, injectBody: null });

      const first = await importer.importBuy({ buyOrderId: 'buy-1', createBody: true });
      assert.equal(first.success, true);
      const bodyId = first.trade.bodyId;

      // Simulate the engine having been running long enough to place a REAL
      // TP for this body, then getting stopped.
      const preStop = readRegimeStateFile();
      const body = preStop.position.celestialBodies.find((b) => b.id === bodyId);
      body.tpOrderId = 'tp-live-on-exchange';
      body.tpPrice = 95000;
      body.assetOnOrder = buyFills[0].size;
      fs.writeFileSync(path.join(fundPaths.resolveFundDataDir(EXCHANGE, PAIR), 'regime-state.json'), JSON.stringify(preStop, null, 2));

      fillsByOrder['buy-1'] = buyFills;
      const second = await importer.importBuy({ buyOrderId: 'buy-1', createBody: true });

      assert.equal(second.success, true);
      assert.equal(second.extended, true);
      assert.equal(second.needsTpReprice, true);

      const saved = readRegimeStateFile();
      const savedBody = saved.position.celestialBodies.find((b) => b.id === bodyId);
      assert.equal(savedBody.tpOrderId, 'tp-live-on-exchange', 'the real, still-resting exchange order must not be touched or orphaned');
      assert.equal(savedBody.needsTpReprice, true, 'flagged for the engine\'s startup reprice pass to pick up');
      assert.ok(
        Math.abs(savedBody.assetQty - (buyFills[0].size + buyFills[1].size)) < 1e-9,
        'the body still grows to include the new fill'
      );
    });

    it('extendPersistedBody marks a stranded saved body reshapePending', async () => {
      const fillsByOrder = { 'buy-1': [buyFills[0]] };
      const adapter = createFakeAdapter({ fillsByOrder });
      const importer = createImporter({ adapter, injectBody: null });

      const first = await importer.importBuy({ buyOrderId: 'buy-1', createBody: true });
      assert.equal(first.success, true);
      const bodyId = first.trade.bodyId;

      const preStop = readRegimeStateFile();
      const stranded = preStop.position.celestialBodies.find((b) => b.id === bodyId);
      stranded.recovery = { source: 'ema50d', targetPrice: 66400, strandedAt: 5, updatedAt: 5 };
      fs.writeFileSync(path.join(fundPaths.resolveFundDataDir(EXCHANGE, PAIR), 'regime-state.json'), JSON.stringify(preStop, null, 2));

      fillsByOrder['buy-1'] = buyFills;
      const second = await importer.importBuy({ buyOrderId: 'buy-1', createBody: true });
      assert.equal(second.extended, true);

      const saved = readRegimeStateFile().position.celestialBodies.find((b) => b.id === bodyId);
      assert.equal(saved.recovery.reshapePending, true);
      assert.equal(saved.recovery.targetPrice, 66400);
    });

    it('extends the persisted body on regime-state.json with fills that arrived since it was created (engine not running)', async () => {
      const fillsByOrder = { 'buy-1': [buyFills[0]] };
      const adapter = createFakeAdapter({ fillsByOrder });
      const importer = createImporter({ adapter, injectBody: null });

      const first = await importer.importBuy({ buyOrderId: 'buy-1', createBody: true });
      assert.equal(first.success, true);
      const firstBodyId = first.trade.bodyId;
      const firstSaved = readRegimeStateFile();
      assert.equal(firstSaved.position.celestialBodies.length, 1);
      assert.equal(firstSaved.position.celestialBodies[0].assetQty, buyFills[0].size);

      fillsByOrder['buy-1'] = buyFills;

      const second = await importer.importBuy({ buyOrderId: 'buy-1', createBody: true });

      assert.equal(second.success, true);
      assert.equal(second.extended, true);
      assert.equal(second.trade.bodyId, firstBodyId);

      const saved = readRegimeStateFile();
      assert.equal(saved.position.celestialBodies.length, 1, 'no second body may be persisted');
      assert.ok(
        Math.abs(saved.position.celestialBodies[0].assetQty - (buyFills[0].size + buyFills[1].size)) < 1e-9,
        'the persisted body grew to include the new fill'
      );
      for (const row of fillLedger.getFillsForOrder('buy-1')) {
        assert.equal(row.bodyId, firstBodyId);
      }
      assert.equal(second.trade.buySize, buyFills[0].size + buyFills[1].size);
    });

    // Codex review: a crash between extendPersistedBody's own
    // saveFundRegimeState() and this file's ledger-linkage write must not let a
    // retry double-count the same delta. Simulates that exact crash window
    // by hand-editing regime-state.json to already reflect the extension
    // (as extendPersistedBody would have left it) while the ledger still
    // shows the new fill unlinked — the state a process crash right between
    // those two writes would leave behind.
    it('does not double-count a body extension when regime-state.json was already updated but the ledger link never landed (crash window)', async () => {
      const fillsByOrder = { 'buy-1': [buyFills[0]] };
      const adapter = createFakeAdapter({ fillsByOrder });
      const importer = createImporter({ adapter, injectBody: null });

      const first = await importer.importBuy({ buyOrderId: 'buy-1', createBody: true });
      assert.equal(first.success, true);
      const bodyId = first.trade.bodyId;

      // Simulate the crash: apply the SAME growth extendPersistedBody would
      // (mergeIntoBody's exact bookkeeping) directly to regime-state.json,
      // but leave the fill-ledger row for buy-fill-2 unlinked — exactly as
      // if the process died right after saveFundRegimeState() but before
      // fillLedger.persist() ran.
      const preCrash = readRegimeStateFile();
      const body = preCrash.position.celestialBodies.find((b) => b.id === bodyId);
      body.assetQty += buyFills[1].size;
      body.costBasis += buyFills[1].price * buyFills[1].size + buyFills[1].commission;
      body.buyOrders.push({ orderId: 'buy-1', price: buyFills[1].price, assetQty: buyFills[1].size, sizeUsdc: buyFills[1].price * buyFills[1].size + buyFills[1].commission });
      fs.writeFileSync(path.join(fundPaths.resolveFundDataDir(EXCHANGE, PAIR), 'regime-state.json'), JSON.stringify(preCrash, null, 2));

      fillsByOrder['buy-1'] = buyFills;

      const second = await importer.importBuy({ buyOrderId: 'buy-1', createBody: true });

      assert.equal(second.success, true);
      assert.equal(second.extended, true);
      const saved = readRegimeStateFile();
      assert.equal(saved.position.celestialBodies.length, 1);
      assert.ok(
        Math.abs(saved.position.celestialBodies[0].assetQty - (buyFills[0].size + buyFills[1].size)) < 1e-9,
        'the second fill must be counted exactly once, not twice'
      );
      // The ledger link that was actually missing before this retry is now
      // present — the whole point of retrying at all.
      for (const row of fillLedger.getFillsForOrder('buy-1')) {
        assert.equal(row.bodyId, bodyId);
      }
    });

    // A retry can find new fills for a body that no longer exists anywhere
    // live — e.g. its TP fully closed between the first import and this
    // retry, splicing it out of the engine's position. There is nothing to
    // extend, so the call must FAIL (not report success) and must NOT link
    // the new rows to the defunct body — codex review: linking them
    // unconditionally would make the next retry find zero "unlinked" rows
    // and skip straight past this whole block, permanently hiding the gap
    // even after whatever made the body disappear is fixed.
    it('fails without linking the new fills when the existing body can no longer be found, and stays retryable', async () => {
      const fillsByOrder = { 'buy-1': [buyFills[0]] };
      const adapter = createFakeAdapter({ fillsByOrder });
      let extendAttempts = 0;
      const bodies = [];
      const importer = createImporter({
        adapter,
        injectBody: async (body) => {
          bodies.push(body);
          return { tpPlaced: true };
        },
        extendBody: (bodyId, totals) => {
          extendAttempts++;
          const body = bodies.find((b) => b.id === bodyId);
          if (!body) return { success: false, error: 'Body not found' };
          // extendBody receives the FULL current total, not a delta.
          body.assetQty = totals.assetQty;
          body.costBasis = totals.costBasis;
          return { success: true, bodyId, tier: body.tier };
        },
      });

      const first = await importer.importBuy({ buyOrderId: 'buy-1', createBody: true });
      assert.equal(first.success, true);
      const bodyId = first.trade.bodyId;

      // The body closed and was spliced out of the live position before the
      // retry — simulated by removing it from the fake engine's bodies.
      bodies.length = 0;

      fillsByOrder['buy-1'] = buyFills;

      const second = await importer.importBuy({ buyOrderId: 'buy-1', createBody: true });

      assert.equal(second.success, false);
      assert.match(second.error, /Failed to extend body/);
      assert.equal(extendAttempts, 1);
      // The new (second) fill row must stay UNLINKED — not stamped onto the
      // defunct body id — so a future retry still sees it as new.
      const rows = fillLedger.getFillsForOrder('buy-1');
      assert.equal(rows.length, 2);
      const oldRow = rows.find((r) => r.tradeId === buyFills[0].tradeId);
      const newRow = rows.find((r) => r.tradeId === buyFills[1].tradeId);
      assert.equal(oldRow.bodyId, bodyId, 'the original fill stays linked to its original body');
      assert.equal(newRow.bodyId, undefined, 'the new fill must NOT be linked to a body that failed to absorb it');
      // The trade record's totals must NOT have been refreshed on a failed extend.
      const stillStored = store.getById(first.trade.id);
      assert.equal(stillStored.buySize, buyFills[0].size);

      // Self-healing: once a body exists again to extend, a further retry
      // must pick the still-unlinked fill back up and succeed.
      bodies.push({ id: bodyId, assetQty: buyFills[0].size, costBasis: buyFills[0].price * buyFills[0].size });
      const third = await importer.importBuy({ buyOrderId: 'buy-1', createBody: true });
      assert.equal(third.success, true);
      assert.equal(third.extended, true);
      assert.equal(extendAttempts, 2);
      for (const row of fillLedger.getFillsForOrder('buy-1')) {
        assert.equal(row.bodyId, bodyId);
      }
    });

    // Issue #3619: the store records the full exchange total BEFORE the extend
    // runs, so a failed extend must not leave a retry believing it happened.
    describe('an engine-owned buy with unbooked fills (#3619)', () => {
      const [first, second] = buyFills;
      const fullQty = first.size + second.size;
      const fullQuote = first.price * first.size + second.price * second.size;

      /** A saved engine body holding `held` fills of buy-1, as the engine left it. */
      const saveEngineBody = (id, held = [first]) => {
        const { createNewBody } = require('../src/regime/celestial-hierarchy');
        const { saveFundRegimeState, createInitialRegimePositionState, createInitialRegimeState } = require('../src/regime/regime-state-store');
        const assetQty = held.reduce((sum, f) => sum + f.size, 0);
        const costBasis = held.reduce((sum, f) => sum + f.price * f.size + f.commission, 0);
        const body = { ...createNewBody({ assetQty, costBasis, avgPrice: costBasis / assetQty }, 'buy-1'), id };
        saveFundRegimeState(EXCHANGE, PAIR, {
          position: { ...createInitialRegimePositionState(), celestialBodies: [body] }, regime: createInitialRegimeState(),
        });
      };
      const stampEngineFill = (bodyId) => {
        fillLedger.ingestFill({ ...first, orderId: 'buy-1' }, null, { skipPersist: true, cycleId: null });
        fillLedger.annotateFillsByOrderId('buy-1', { bodyId, isBodyOwned: true });
        fillLedger.persist();
      };
      const adapterFor = (fills = buyFills) => createFakeAdapter({ fillsByOrder: { 'buy-1': fills } });
      const noExtend = async () => assert.fail('must not extend');

      it('extends again on retry after a failed extend, then links once', async () => {
        stampEngineFill('engine-body');
        saveEngineBody('engine-body');
        const calls = [];
        const importer = createImporter({
          adapter: adapterFor(),
          injectBody: async () => assert.fail('must not inject a second body'),
          extendBody: async (bodyId, totals) => {
            calls.push({ bodyId, qty: totals.assetQty });
            return calls.length === 1
              ? { success: false, error: 'Existing TP unresolved' }
              : { success: true, bodyId, tier: 'planet' };
          },
        });

        const failed = await importer.importBuy({ buyOrderId: 'buy-1' });
        assert.equal(failed.success, false);
        assert.equal(store.getAll()[0].status, STATUS.BUY_RECORDED);

        const retried = await importer.importBuy({ buyOrderId: 'buy-1' });
        assert.equal(retried.success, true);
        assert.equal(retried.extended, true);
        assert.deepEqual(calls, [{ bodyId: 'engine-body', qty: fullQty }, { bodyId: 'engine-body', qty: fullQty }]);
        assert.deepEqual(fillLedger.getFillsForOrder('buy-1').map((r) => r.bodyId), ['engine-body', 'engine-body']);
        assert.equal(retried.trade.status, STATUS.TP_PENDING);
        assert.equal(retried.trade.bodyIntent.phase, 'committed');

        const third = await importer.importBuy({ buyOrderId: 'buy-1' });
        assert.equal(third.alreadyImported, true);
        assert.equal(calls.length, 2);
      });

      it('extends the live merge survivor on a first import with a stale ledger bodyId', async () => {
        stampEngineFill('absorbed-body');
        saveEngineBody('survivor-body');

        const result = await createImporter({ adapter: adapterFor() }).importBuy({ buyOrderId: 'buy-1' });

        assert.equal(result.success, true);
        assert.equal(result.trade.bodyId, 'survivor-body');
        assert.ok(Math.abs(readRegimeStateFile().position.celestialBodies[0].assetQty - fullQty) < 1e-9);
        assert.deepEqual(fillLedger.getFillsForOrder('buy-1').map((r) => r.bodyId), ['survivor-body', 'survivor-body']);
      });

      it('records every ledger row of the order, not only the fills this fetch returned', async () => {
        stampEngineFill('engine-body');
        saveEngineBody('engine-body');

        const result = await createImporter({ adapter: adapterFor([second]) }).importBuy({ buyOrderId: 'buy-1' });

        assert.equal(result.extended, true);
        assert.ok(Math.abs(result.trade.buySize - fullQty) < 1e-9);
        assert.ok(Math.abs(result.trade.buyQuoteAmount - fullQuote) < 1e-9);
        assert.ok(Math.abs(result.trade.buyPrice - fullQuote / fullQty) < 1e-6);
        assert.deepEqual(result.trade.buyFillTradeIds, [first.tradeId, second.tradeId]);
      });

      /** Leave the record BUY_RECORDED, as a first attempt with a refused extend does. */
      const failFirstExtend = async () => {
        const importer = createImporter({ adapter: adapterFor(), extendBody: async () => ({ success: false, error: 'busy' }) });
        assert.equal((await importer.importBuy({ buyOrderId: 'buy-1' })).success, false);
      };

      it('leaves a body that already holds the whole buy unchanged on a retried extend', async () => {
        saveEngineBody('engine-body', buyFills);
        await failFirstExtend();
        const before = readRegimeStateFile().position.celestialBodies[0];

        const retried = await createImporter({ adapter: adapterFor() }).importBuy({ buyOrderId: 'buy-1' });

        assert.equal(retried.success, true);
        assert.equal(retried.trade.status, STATUS.TP_PENDING);
        assert.deepEqual(readRegimeStateFile().position.celestialBodies[0], before);
      });

      it('grows a body published by resuming an interrupted intent with the fills that arrived since', async () => {
        saveEngineBody('unrelated-body');
        const state = readRegimeStateFile();
        state.position.celestialBodies = [];
        fs.writeFileSync(path.join(fundPaths.resolveFundDataDir(EXCHANGE, PAIR), 'regime-state.json'), JSON.stringify(state));
        const markTpPlaced = store.markTpPlaced;
        store.markTpPlaced = () => { throw new Error('interrupted linkage'); };
        await assert.rejects(createImporter({ adapter: adapterFor([first]) }).importBuy({ buyOrderId: 'buy-1' }));
        store.markTpPlaced = markTpPlaced;

        const resumed = await createImporter({ adapter: adapterFor() }).importBuy({ buyOrderId: 'buy-1' });

        assert.equal(resumed.extended, true);
        const bodies = readRegimeStateFile().position.celestialBodies;
        assert.equal(bodies.length, 1);
        assert.ok(Math.abs(bodies[0].assetQty - fullQty) < 1e-9);
      });

      /** After a refused extend, the engine body sells `soldQty` of the buy and closes. */
      const failThenRetire = async (soldQty) => {
        stampEngineFill('engine-body');
        saveEngineBody('engine-body');
        await failFirstExtend();
        if (soldQty !== null) fillLedger.recordBuyConsumption('buy-1', 'tp-1', soldQty);
        else fillLedger.annotateFillsByOrderId('buy-1', { sellOrderId: 'tp-1' });
        fillLedger.ingestFill({ tradeId: 'tp-1-fill', orderId: 'tp-1', side: 'sell', size: soldQty ?? first.size, price: 110000, netFee: 0 }, null, { skipPersist: true, cycleId: null });
        fillLedger.annotateFillsByOrderId('tp-1', { bodyId: 'engine-body', isBodyOwned: true, bodyPnl: 5 });
        fillLedger.persist();
        fs.rmSync(path.join(fundPaths.resolveFundDataDir(EXCHANGE, PAIR), 'regime-state.json'));
      };

      it('accepts a retry for a sold body that held the whole buy', async () => {
        await failThenRetire(fullQty);

        const retried = await createImporter({ adapter: adapterFor(), extendBody: noExtend }).importBuy({ buyOrderId: 'buy-1' });

        assert.equal(retried.success, true);
        assert.equal(retried.alreadyImported, true);
        assert.equal(retried.trade.status, STATUS.TP_PENDING);
      });

      it('keeps the buy retryable when the sold body held only part of it', async () => {
        await failThenRetire(first.size);

        const retried = await createImporter({ adapter: adapterFor() }).importBuy({ buyOrderId: 'buy-1' });

        assert.equal(retried.success, false);
        assert.equal(store.getAll()[0].status, STATUS.BUY_RECORDED);
      });

      const late = { ...second, tradeId: 'late-fill', tradeTime: '2026-09-02T12:00:00.000Z' };
      for (const { name, fills } of [{ name: 'the recorded fills', fills: buyFills }, { name: 'a late fill', fills: [...buyFills, late] }]) {
        it(`keeps ${name} retryable when the sale left no consumption record`, async () => {
          await failThenRetire(null);

          const retried = await createImporter({ adapter: adapterFor(fills) }).importBuy({ buyOrderId: 'buy-1' });

          assert.equal(retried.success, false);
          assert.equal(store.getAll()[0].status, STATUS.BUY_RECORDED);
        });
      }
    });

    // Issue #691 review follow-up: the top-of-function retry guard (trade.bodyId
    // / STATUS.TP_PENDING) only fires once a PRIOR call reached store.markTpPlaced.
    // If an earlier call's injectBody actually pushed the real body and placed its
    // TP, but the call then rejected before markTpPlaced ran (e.g. saveLiveState()
    // throwing), the trade store never learns about that body — so a retry falls
    // through the guard, creates a second phantom body, and calls injectBody again.
    // regime-engine's own injectBody refuses that as a duplicate of the real body;
    // importBuy must honor the refusal and re-link the trade/ledger to the real
    // body, never to the phantom it just (correctly) failed to inject.
    it('re-links the trade to the existing body when injectBody refuses a retried duplicate', async () => {
      const engineBodies = [];
      const adapter = createFakeAdapter({ fillsByOrder: { 'buy-1': buyFills } });
      const importer = createImporter({
        adapter,
        injectBody: async (body) => {
          const duplicate = engineBodies.find((b) => b.sourceOrderIds[0] === body.sourceOrderIds[0]);
          if (duplicate) {
            return { success: false, error: 'duplicate body', bodyId: duplicate.id, tpPlaced: true };
          }
          // Real regime-engine behavior: push + place TP happen BEFORE the
          // final saveLiveState() call, so a throw there still leaves the
          // body live in the engine.
          engineBodies.push(body);
          throw new Error('saveLiveState failed (simulated)');
        },
      });

      await assert.rejects(
        importer.importBuy({ buyOrderId: 'buy-1', createBody: true }),
        /saveLiveState failed/,
      );
      assert.equal(engineBodies.length, 1, 'the real body was pushed into the engine despite the later throw');
      const realBodyId = engineBodies[0].id;

      const beforeRetry = store.getAll();
      assert.equal(beforeRetry.length, 1);
      assert.equal(beforeRetry[0].bodyId, null, 'the trade store never learned about the real body');

      const second = await importer.importBuy({ buyOrderId: 'buy-1', createBody: true });

      assert.equal(second.success, true);
      assert.equal(second.alreadyImported, true);
      assert.equal(engineBodies.length, 1, 'no second body was ever pushed into the engine');
      assert.equal(second.trade.bodyId, realBodyId, 'the trade must link to the real, live body — not the refused phantom');

      const rows = fillLedger.getFillsForOrder('buy-1');
      assert.ok(rows.length > 0);
      for (const row of rows) {
        assert.equal(row.bodyId, realBodyId, 'fill-ledger rows must point at the real body, not the phantom');
      }
    });

    it('persists exactly one body to regime-state.json across a retried import (createBody:true, engine not running)', async () => {
      const adapter = createFakeAdapter({ fillsByOrder: { 'buy-1': buyFills } });
      const importer = createImporter({ adapter, injectBody: null });

      const first = await importer.importBuy({ buyOrderId: 'buy-1', createBody: true });
      const second = await importer.importBuy({ buyOrderId: 'buy-1', createBody: true });

      assert.equal(first.success, true);
      assert.equal(second.success, true);
      assert.equal(second.trade.bodyId, first.trade.bodyId);
      assert.equal(second.alreadyImported, true);

      const saved = readRegimeStateFile();
      assert.ok(saved, 'regime-state.json was written');
      assert.equal(saved.position.celestialBodies.length, 1, 'only one body must be persisted across the retry');
    });

    // Issue #691 review follow-up (codex): injectBody can fail for a reason
    // OTHER than a confirmed duplicate — e.g. {success:false, error:'Engine
    // not running'} from a race with regime:start/stop. Before this fix,
    // importBuy unconditionally called store.markTpPlaced regardless of the
    // injection outcome, marking the trade TP_PENDING against a body that
    // was never actually pushed into the engine. Combined with the new
    // top-of-function retry guard, that permanently short-circuited every
    // future retry on the same buyOrderId, orphaning the fill for good.
    it('leaves the trade retryable when injectBody fails without a confirmed duplicate', async () => {
      const adapter = createFakeAdapter({ fillsByOrder: { 'buy-1': buyFills } });
      let calls = 0;
      const importer = createImporter({
        adapter,
        injectBody: async () => {
          calls++;
          if (calls === 1) return { success: false, error: 'Engine not running' };
          return { success: true, tpPlaced: true };
        },
      });

      const first = await importer.importBuy({ buyOrderId: 'buy-1', createBody: true });
      assert.equal(first.success, false);
      assert.match(first.error, /Engine not running/);

      const afterFirst = store.getAll();
      assert.equal(afterFirst.length, 1);
      assert.equal(afterFirst[0].bodyId, null, 'a failed injection must never be linked to the trade');
      assert.notEqual(afterFirst[0].status, STATUS.TP_PENDING, 'the trade must stay retryable, not TP_PENDING');
      // Ownership is only stamped once a body is durable. The initial
      // refusal keeps its durable intent so a reloaded page can offer Resume.
      const rowAfterFirst = fillLedger.getFillsForOrder('buy-1')[0];
      assert.ok(!rowAfterFirst.bodyId);
      assert.ok(!rowAfterFirst.isBodyOwned);
      assert.equal(afterFirst[0].bodyIntent.phase, 'pending');
      const intentBodyId = afterFirst[0].bodyIntent.bodyId;
      assert.equal(readManualTradesFile().trades[0].bodyIntent.bodyId, intentBodyId);

      // A retry (e.g. once the engine finishes starting) must actually try
      // again — the top-of-function guard must not silently treat this as
      // already imported.
      const second = await importer.resumeBodyImport({ tradeId: afterFirst[0].id });
      assert.equal(second.success, true);
      assert.equal(calls, 2, 'the retry must call injectBody again, not skip it');
      assert.equal(second.trade.status, STATUS.TP_PENDING);
      assert.ok(second.trade.bodyId);
      assert.equal(second.trade.bodyId, intentBodyId, 'resume keeps the original publication identity');
      assert.equal(fillLedger.getFillsForOrder('buy-1')[0].bodyId, second.trade.bodyId);
    });

    // Issue #691 review follow-up (codex, rounds 3-4): a body that fully
    // closes (its TP completely fills) is spliced out of
    // positionState.celestialBodies, so injectBody's in-memory duplicate
    // check can't see it on a later retry. The fill ledger still can:
    // placeBodyTp stamps BOTH `bodyId` and `sellOrderId` onto a body's buy
    // fills the moment its TP is PLACED (crash-resilient linkage, AGENTS.md),
    // before the sell ever fills, and that stamp survives the body's later
    // removal. A retry must consult `bodyId` specifically (round 4: a bare
    // `sellOrderId` alone is NOT safe — recalculateCycles' generic
    // cycle-completion auto-link stamps that onto every buy in a >=50%-sold
    // cycle for display, without a bodyId) and refuse to create a second
    // body — otherwise it would fabricate a live position (and place a real
    // second TP sell) for an asset that was already sold.
    it('refuses to create a second body once the buy fills are already linked to a body in the ledger', async () => {
      const adapter = createFakeAdapter({ fillsByOrder: { 'buy-1': buyFills } });
      let calls = 0;
      const importer = createImporter({
        adapter,
        injectBody: async () => {
          calls++;
          // Mimic placeBodyTp's real side effect: stamp bodyId + sellOrderId
          // onto the buy fills at TP PLACEMENT time, then fail before
          // returning — the crash-resilient ledger linkage survives the
          // failure even though the trade store update never runs.
          fillLedger.annotateFillsByOrderId('buy-1', { bodyId: 'body-live-1', sellOrderId: 'tp-order-1' });
          fillLedger.persist();
          throw new Error('saveLiveState failed (simulated)');
        },
      });

      await assert.rejects(importer.importBuy({ buyOrderId: 'buy-1', createBody: true }));
      assert.equal(calls, 1);

      // Simulates the window in which that TP goes on to fully fill and its
      // body is removed from the engine's live position before the operator
      // retries — exactly what makes the in-memory duplicate check blind. The
      // fill handler books that sale against the body before removing it.
      fillLedger.ingestFill({ tradeId: 'tp-fill-1', orderId: 'tp-order-1', side: 'sell', size: 0.003, price: 95000, netFee: 0 }, null, { skipPersist: true, cycleId: null });
      fillLedger.annotateFillsByOrderId('tp-order-1', { bodyId: 'body-live-1', isBodyOwned: true, bodyPnl: 1 });
      fillLedger.persist();
      const second = await importer.importBuy({ buyOrderId: 'buy-1', createBody: true });

      assert.equal(second.success, true);
      assert.equal(second.alreadyImported, true);
      assert.equal(calls, 1, 'injectBody must never be called again once the buy is already linked to a body');
      assert.equal(store.getAll().length, 1);
      // The trade record must be linked to the REAL body the ledger already
      // knows about — not left orphaned, and never a fresh id of its own.
      assert.equal(store.getAll()[0].bodyId, 'body-live-1');
      assert.equal(store.getAll()[0].status, STATUS.TP_PENDING);
    });

    it('does not skip body creation merely because a cycle-completion sellOrderId is present without a bodyId', async () => {
      const adapter = createFakeAdapter({ fillsByOrder: { 'buy-1': buyFills } });
      const importer = createImporter({ adapter, injectBody: null });

      // Ledger-only import first (createBody:false) — the fills exist in the
      // ledger but no body/TP has ever been created for them.
      await importer.importBuy({ buyOrderId: 'buy-1', createBody: false });

      // Simulate recalculateCycles' "auto-link buys to sells within
      // completed cycles" step (fill-ledger.js) blanket-stamping sellOrderId
      // onto this buy purely because its cycle crossed the 50%-sold
      // heuristic — NOT proof this specific buy's own quantity was sold, and
      // critically WITHOUT a bodyId (that field is only ever set by an
      // actual body-creation flow).
      fillLedger.annotateFillsByOrderId('buy-1', { sellOrderId: 'unrelated-cycle-sell' });
      fillLedger.persist();

      const result = await importer.importBuy({ buyOrderId: 'buy-1', createBody: true });

      assert.equal(result.success, true);
      assert.notEqual(result.alreadyImported, true, 'a bare cycle-linkage sellOrderId must not be treated as already-imported');
      assert.ok(result.trade.bodyId, 'a body must still be created for this genuinely-unmanaged buy');
      const saved = readRegimeStateFile();
      assert.equal(saved.position.celestialBodies.length, 1);
    });

    it('detects an engine-stopped body already persisted to disk even if markTpPlaced never completes (crash window)', async () => {
      const adapter = createFakeAdapter({ fillsByOrder: { 'buy-1': buyFills } });
      const importer = createImporter({ adapter, injectBody: null });

      // Simulate a process crash between persistBodyToDisk succeeding and
      // store.markTpPlaced ever completing — the fill-ledger bodyId
      // annotation (stamped and persisted BEFORE persistBodyToDisk even
      // runs) must survive this window even though the trade store's
      // bodyId/status update does not.
      const realMarkTpPlaced = store.markTpPlaced;
      let markCalls = 0;
      store.markTpPlaced = (...args) => {
        markCalls++;
        if (markCalls === 1) throw new Error('process crashed (simulated)');
        return realMarkTpPlaced.apply(store, args);
      };
      try {
        await assert.rejects(importer.importBuy({ buyOrderId: 'buy-1', createBody: true }));
      } finally {
        store.markTpPlaced = realMarkTpPlaced;
      }

      const beforeRetry = store.getAll();
      assert.equal(beforeRetry.length, 1);
      assert.equal(beforeRetry[0].bodyId, null, 'the trade store never learned about the persisted body');
      const savedBefore = readRegimeStateFile();
      assert.ok(savedBefore, 'the body was persisted to regime-state.json despite the later crash');
      assert.equal(savedBefore.position.celestialBodies.length, 1);

      // The order fills again before the operator retries the crashed import.
      adapter.getOrderFills = async () => [
        ...buyFills,
        makeFill({ tradeId: 'late-buy-fill', size: 0.002, price: 101000 }),
      ];

      const second = await importer.importBuy({ buyOrderId: 'buy-1', createBody: true });

      assert.equal(second.success, true);
      assert.equal(second.alreadyImported, true);
      assert.equal(second.extended, true);
      const savedAfter = readRegimeStateFile();
      assert.equal(savedAfter.position.celestialBodies.length, 1, 'no second body may be persisted');
      assert.equal(second.trade.bodyId, savedBefore.position.celestialBodies[0].id, 'the retry must link the trade record to the already-persisted body');
      assert.equal(second.trade.status, STATUS.TP_PENDING);
      const fullSize = buyFills.reduce((sum, fill) => sum + fill.size, 0) + 0.002;
      assert.equal(savedAfter.position.celestialBodies[0].assetQty, fullSize);
      assert.equal(second.trade.buySize, fullSize);
      assert.equal(fillLedger.getFillsForOrder('buy-1').length, buyFills.length + 1);
      assert.ok(fillLedger.getFillsForOrder('buy-1').every((row) => row.bodyId === second.trade.bodyId));
    });

    // Issue #1022: the pre-fix importer stamped ledger ownership BEFORE any
    // body was saved, so a crash or a thrown regime-state.json publication in
    // between left a ledger bodyId with no body, and the next replay reported
    // success/TP_PENDING off that stamp alone. Body creation is now a durable
    // intent: published first, linked second, resumed on retry/cold start.
    describe('interrupted body creation (#1022)', () => {
      const singleFill = [makeFill({ tradeId: 'intent-buy-1', size: 0.01, price: 100000, commission: 1, totalCommission: 1 })];

      /** Discard every in-memory handle and reload ledger + store from disk. */
      const coldReload = () => {
        const { createFillLedger } = require('../src/ledger/fill-ledger');
        fillLedger = createFillLedger(EXCHANGE, 'BTC-USDC', PAIR);
        fillLedger.load();
        const { createManualTradeStore } = require('../src/ledger/manual-trade-store');
        store = createManualTradeStore(EXCHANGE, PAIR);
        store.load();
      };

      /** Run `fn` with every regime-state.json rename failing ENOSPC. */
      const withRegimeStateEnospc = async (fn) => {
        const realRename = fs.renameSync;
        fs.renameSync = (from, to) => {
          if (String(to).endsWith('regime-state.json')) {
            throw Object.assign(new Error('ENOSPC: no space left on device, rename'), { code: 'ENOSPC' });
          }
          return realRename(from, to);
        };
        try {
          return await fn();
        } finally {
          fs.renameSync = realRename;
        }
      };

      const savedBodies = () => readRegimeStateFile()?.position?.celestialBodies || [];

      /** Remove every body from regime-state.json, keeping aggregates consistent. */
      const dropSavedBodies = () => {
        const { syncPositionState } = require('../src/regime/celestial-hierarchy');
        const stateFile = path.join(fundPaths.resolveFundDataDir(EXCHANGE, PAIR), 'regime-state.json');
        const state = readRegimeStateFile();
        state.position.celestialBodies = [];
        syncPositionState(state.position, []);
        fs.writeFileSync(stateFile, JSON.stringify(state));
      };

      /** The ledger trail of a body TP sale: placeBodyTp's link, then the booked sell. */
      const bookBodySale = (buyOrderId, sellOrderId, bodyId) => {
        fillLedger.annotateFillsByOrderId(buyOrderId, { sellOrderId, bodyId });
        fillLedger.ingestFill({ tradeId: `${sellOrderId}-fill`, orderId: sellOrderId, side: 'sell', size: 0.009, price: 110000, netFee: 0 }, null, { skipPersist: true, cycleId: null });
        fillLedger.annotateFillsByOrderId(sellOrderId, { bodyId, isBodyOwned: true, bodyPnl: 5 });
        fillLedger.persist();
      };

      /** Fake running engine that mirrors injectBody's duplicate refusal. */
      const createFakeEngine = () => {
        const bodies = [];
        const injected = [];
        return {
          bodies,
          injected,
          injectBody: async (body) => {
            injected.push(body);
            const duplicate = bodies.find((b) => b.id === body.id || b.sourceOrderIds.includes(body.sourceOrderIds[0]));
            if (duplicate) return { success: false, error: 'duplicate body', bodyId: duplicate.id, tpPlaced: true };
            bodies.push(body);
            return { success: true, bodyId: body.id, tpPlaced: true };
          },
        };
      };

      const leaveInterruptedImport = async (buyOrderId = 'buy-1') => {
        const adapter = createFakeAdapter({ fillsByOrder: { [buyOrderId]: singleFill.map((fill) => ({ ...fill, tradeId: `${buyOrderId}-fill` })) } });
        await assert.rejects(createImporter({
          adapter,
          injectBody: async () => { throw new Error('interrupted publication'); },
        }).importBuy({ buyOrderId, createBody: true }), /interrupted publication/);
        return store.getAll().find((trade) => trade.buyOrderId === buyOrderId);
      };

      it('resumes only the selected import after reload without fetching exchange fills', async () => {
        const pending = await leaveInterruptedImport();
        const other = await leaveInterruptedImport('buy-2');
        const expectedBodyId = pending.bodyIntent.bodyId;
        coldReload();
        const adapter = createFakeAdapter();
        adapter.getOrderFills = async () => assert.fail('resuming must not depend on exchange history');
        const importer = createImporter({ adapter });

        const result = await importer.resumeBodyImport({ tradeId: pending.id });

        assert.equal(result.success, true);
        assert.equal(result.trade.id, pending.id);
        assert.equal(result.trade.status, STATUS.TP_PENDING);
        assert.equal(result.trade.bodyId, expectedBodyId);
        assert.equal(result.trade.bodyIntent.phase, 'committed');
        assert.equal(savedBodies().length, 1);
        assert.equal(savedBodies()[0].id, expectedBodyId);
        assert.equal(store.getById(other.id).bodyIntent.phase, 'pending', 'another import must stay untouched');
        assert.deepEqual(adapter.calls, { getOrderFills: [], placeLimitBuy: [], getOrder: [] });

        const again = await importer.resumeBodyImport({ tradeId: pending.id });
        assert.equal(again.success, true);
        assert.equal(again.alreadyImported, true);
        assert.equal(savedBodies().length, 1);
      });

      it('keeps the durable resume handle after a repeated engine refusal', async () => {
        const pending = await leaveInterruptedImport();
        const bodyId = pending.bodyIntent.bodyId;
        coldReload();
        const refused = await createImporter({
          adapter: {}, injectBody: async () => ({ success: false, error: 'Engine not running' }),
        }).resumeBodyImport({ tradeId: pending.id });

        assert.equal(refused.success, false);
        assert.match(refused.error, /Engine not running/);
        coldReload();
        assert.equal(store.getById(pending.id).bodyIntent.phase, 'pending');
        assert.equal(store.getById(pending.id).bodyIntent.bodyId, bodyId);
        assert.equal(savedBodies().length, 0);
        const recovered = await createImporter({ adapter: {} }).resumeBodyImport({ tradeId: pending.id });
        assert.equal(recovered.success, true);
        assert.equal(recovered.trade.bodyId, bodyId);
      });

      it('keeps the durable resume handle when position state cannot be read', async () => {
        const pending = await leaveInterruptedImport();
        const stateFile = path.join(fundPaths.resolveFundDataDir(EXCHANGE, PAIR), 'regime-state.json');
        fs.writeFileSync(stateFile, '{invalid json');
        const refused = await createImporter({ adapter: {} }).resumeBodyImport({ tradeId: pending.id });

        assert.equal(refused.success, false);
        assert.match(refused.error, /corrupted or unreadable/);
        coldReload();
        assert.equal(store.getById(pending.id).bodyIntent.phase, 'pending');
        assert.equal(store.getById(pending.id).status, STATUS.BUY_RECORDED);
      });

      it('reports a failed resume write and remains resumable after reload', async () => {
        const pending = await leaveInterruptedImport();
        const refused = await withRegimeStateEnospc(() =>
          createImporter({ adapter: {} }).resumeBodyImport({ tradeId: pending.id }));
        assert.equal(refused.success, false);
        assert.match(refused.error, /ENOSPC/);
        coldReload();
        assert.equal(store.getById(pending.id).bodyIntent.phase, 'pending');
        assert.equal(savedBodies().length, 0);
        assert.equal((await createImporter({ adapter: {} }).resumeBodyImport({ tradeId: pending.id })).success, true);
      });

      it('serializes concurrent resume actions without injecting a second body', async () => {
        const pending = await leaveInterruptedImport();
        const engine = createFakeEngine();
        /** @type {PromiseWithResolvers<void>} */
        const { promise: blocked, resolve: release } = Promise.withResolvers();
        /** @type {PromiseWithResolvers<void>} */
        const { promise: started, resolve: entered } = Promise.withResolvers();
        const injectBody = async (body) => { entered(); await blocked; return engine.injectBody(body); };
        const first = createImporter({ adapter: {}, injectBody }).resumeBodyImport({ tradeId: pending.id });
        await started;
        const second = createImporter({ adapter: {}, injectBody }).resumeBodyImport({ tradeId: pending.id });
        release();
        const [a, b] = await Promise.all([first, second]);

        assert.equal(a.success, true);
        assert.equal(b.success, true);
        assert.equal(b.alreadyImported, true);
        assert.equal(engine.injected.length, 1);
        assert.equal(a.trade.bodyId, b.trade.bodyId);
      });

      it('resumes a retired body by linking its record and never republishes sold inventory', async () => {
        const adapter = createFakeAdapter({ fillsByOrder: { 'buy-1': singleFill } });
        store.markTpPlaced = () => { throw new Error('interrupted linkage'); };
        await assert.rejects(createImporter({ adapter }).importBuy({ buyOrderId: 'buy-1', createBody: true }));
        const [savedBody] = savedBodies();
        coldReload();
        const [pending] = store.getAll();
        bookBodySale('buy-1', 'tp-1', savedBody.id);
        dropSavedBodies();
        const importer = createImporter({ adapter: {}, injectBody: async () => assert.fail('sold body must not be recreated') });

        const result = await importer.resumeBodyImport({ tradeId: pending.id });
        assert.equal(result.success, true);
        assert.equal(result.trade.bodyId, savedBody.id);
        assert.equal(result.trade.bodyIntent.phase, 'committed');
        assert.equal(savedBodies().length, 0);
        coldReload();
        const again = await createImporter({ adapter: {}, injectBody: async () => assert.fail('committed retry must be a no-op') })
          .resumeBodyImport({ tradeId: pending.id });
        assert.equal(again.success, true);
        assert.equal(again.alreadyImported, true);
        assert.equal(savedBodies().length, 0);
      });

      it('rejects invalid ids, wrong trade types and ledger-only imports without publishing', async () => {
        const importer = createImporter({ adapter: {}, injectBody: async () => assert.fail('invalid resume must not publish') });
        for (const tradeId of [undefined, null, '', ' ', 1, {}, []]) {
          const result = await importer.resumeBodyImport({ tradeId });
          assert.equal(result.success, false);
          assert.match(result.error, /non-blank string/);
        }
        assert.match((await importer.resumeBodyImport({ tradeId: 'unknown' })).error, /not found/);
        const adapter = createFakeAdapter({ fillsByOrder: { 'buy-1': singleFill } });
        const recorded = await createImporter({ adapter }).importBuy({ buyOrderId: 'buy-1', createBody: false });
        assert.match((await importer.resumeBodyImport({ tradeId: recorded.trade.id })).error, /no interrupted body import/);
        recorded.trade.tradeType = 'sell_first';
        assert.match((await importer.resumeBodyImport({ tradeId: recorded.trade.id })).error, /not a buy import/);
        assert.equal(savedBodies().length, 0);
      });

      it('cold retry after an ENOSPC publishing regime-state.json saves exactly one body (engine stopped)', async () => {
        const adapter = createFakeAdapter({ fillsByOrder: { 'buy-1': singleFill } });

        await withRegimeStateEnospc(() => assert.rejects(
          createImporter({ adapter, injectBody: null }).importBuy({ buyOrderId: 'buy-1', createBody: true }),
          /ENOSPC/,
        ));

        // Nothing claims ownership of inventory no body holds.
        assert.equal(savedBodies().length, 0);
        const rows = fillLedger.getFillsForOrder('buy-1');
        assert.equal(rows.length, 1);
        assert.ok(!rows[0].bodyId, 'no ledger ownership before a body is saved');
        assert.ok(!rows[0].isBodyOwned);
        const [pending] = store.getAll();
        assert.equal(pending.status, STATUS.BUY_RECORDED);
        assert.equal(pending.bodyIntent.phase, 'pending');
        const intentBodyId = pending.bodyIntent.bodyId;

        // Cold reload, then replay the unchanged order.
        coldReload();
        const retried = await createImporter({ adapter, injectBody: null }).importBuy({ buyOrderId: 'buy-1', createBody: true });

        assert.equal(retried.success, true);
        const bodies = savedBodies();
        assert.equal(bodies.length, 1, 'exactly one saved body for the buy');
        assert.equal(bodies[0].id, intentBodyId, 'the resumed body keeps the intent\'s identity');
        assert.equal(bodies[0].assetQty, 0.01);
        assert.equal(retried.trade.status, STATUS.TP_PENDING);
        assert.equal(retried.trade.bodyId, intentBodyId);
        assert.equal(retried.trade.bodyIntent.phase, 'committed');
        assert.equal(fillLedger.getFillsForOrder('buy-1').length, 1);
        assert.equal(fillLedger.getFillsForOrder('buy-1')[0].bodyId, intentBodyId);

        // A further replay is a plain idempotent no-op.
        const again = await createImporter({ adapter, injectBody: null }).importBuy({ buyOrderId: 'buy-1', createBody: true });
        assert.equal(again.success, true);
        assert.equal(again.alreadyImported, true);
        assert.equal(savedBodies().length, 1);
      });

      it('never turns a repeated thrown publication into success or TP_PENDING', async () => {
        const adapter = createFakeAdapter({ fillsByOrder: { 'buy-1': singleFill } });

        await withRegimeStateEnospc(async () => {
          await assert.rejects(createImporter({ adapter }).importBuy({ buyOrderId: 'buy-1', createBody: true }), /ENOSPC/);
          coldReload();
          await assert.rejects(createImporter({ adapter }).importBuy({ buyOrderId: 'buy-1', createBody: true }), /ENOSPC/);
        });

        assert.equal(savedBodies().length, 0);
        const [trade] = store.getAll();
        assert.equal(trade.status, STATUS.BUY_RECORDED);
        assert.equal(trade.bodyId, null);
        assert.equal(trade.bodyIntent.phase, 'pending');
        assert.ok(!fillLedger.getFillsForOrder('buy-1')[0].bodyId);
      });

      it('recovers a pending intent on cold start without the operator replaying that buy', async () => {
        const adapter = createFakeAdapter({ fillsByOrder: { 'buy-1': singleFill } });
        await withRegimeStateEnospc(() => assert.rejects(
          createImporter({ adapter }).importBuy({ buyOrderId: 'buy-1', createBody: true }),
        ));

        coldReload();
        const results = await createImporter({ adapter }).recoverPendingBodyIntents();

        assert.equal(results.length, 1);
        assert.equal(results[0].success, true);
        assert.equal(results[0].buyOrderId, 'buy-1');
        assert.equal(adapter.calls.getOrderFills.length, 1, 'recovery needs no exchange fetch');
        assert.equal(savedBodies().length, 1);
        const [trade] = store.getAll();
        assert.equal(trade.status, STATUS.TP_PENDING);
        assert.equal(trade.bodyId, savedBodies()[0].id);
        assert.equal(store.getPendingBodyIntents().length, 0);
        assert.deepEqual(await createImporter({ adapter }).recoverPendingBodyIntents(), []);
      });

      it('links an already-saved body after a crash before store linkage, without a duplicate (engine stopped)', async () => {
        const adapter = createFakeAdapter({ fillsByOrder: { 'buy-1': singleFill } });
        store.markTpPlaced = () => { throw new Error('process crashed (simulated)'); };
        await assert.rejects(createImporter({ adapter }).importBuy({ buyOrderId: 'buy-1', createBody: true }), /crashed/);
        assert.equal(savedBodies().length, 1, 'the body was saved before the crash');

        coldReload();
        const retried = await createImporter({ adapter }).importBuy({ buyOrderId: 'buy-1', createBody: true });

        assert.equal(retried.success, true);
        assert.equal(savedBodies().length, 1, 'no duplicate body');
        assert.equal(retried.trade.bodyId, savedBodies()[0].id);
        assert.equal(retried.trade.status, STATUS.TP_PENDING);
      });

      it('links the live body after a crash before store linkage, without a second injection (engine running)', async () => {
        const engine = createFakeEngine();
        const adapter = createFakeAdapter({ fillsByOrder: { 'buy-1': singleFill } });
        store.markTpPlaced = () => { throw new Error('process crashed (simulated)'); };
        await assert.rejects(createImporter({ adapter, injectBody: engine.injectBody }).importBuy({ buyOrderId: 'buy-1', createBody: true }));
        assert.equal(engine.bodies.length, 1);

        coldReload();
        const retried = await createImporter({ adapter, injectBody: engine.injectBody }).importBuy({ buyOrderId: 'buy-1', createBody: true });

        assert.equal(retried.success, true);
        assert.equal(engine.bodies.length, 1, 'no second body was ever accepted');
        assert.equal(retried.trade.bodyId, engine.bodies[0].id);
        assert.equal(retried.trade.status, STATUS.TP_PENDING);
      });

      it('re-injects the same body identity when the engine refused it by throwing (engine running)', async () => {
        const engine = createFakeEngine();
        let attempts = 0;
        // regime-engine's injectBody takes the body back out when its first
        // save throws, so a thrown call leaves nothing live.
        const injectBody = async (body) => {
          attempts++;
          if (attempts === 1) { engine.injected.push(body); throw new Error('ENOSPC: saveLiveState'); }
          return engine.injectBody(body);
        };
        const adapter = createFakeAdapter({ fillsByOrder: { 'buy-1': singleFill } });
        await assert.rejects(createImporter({ adapter, injectBody }).importBuy({ buyOrderId: 'buy-1', createBody: true }), /ENOSPC/);
        assert.equal(store.getAll()[0].status, STATUS.BUY_RECORDED);

        coldReload();
        const retried = await createImporter({ adapter, injectBody }).importBuy({ buyOrderId: 'buy-1', createBody: true });

        assert.equal(retried.success, true);
        assert.equal(engine.bodies.length, 1);
        assert.equal(engine.injected[0].id, engine.injected[1].id, 'the retry publishes the intent\'s body, not a new one');
        assert.equal(retried.trade.bodyId, engine.injected[0].id);
      });

      it('resumes one stable operation for concurrent same-buy imports from separate importers', async () => {
        const engine = createFakeEngine();
        /** @type {PromiseWithResolvers<void>} */
        const { promise: gate, resolve: release } = Promise.withResolvers();
        const injectBody = async (body) => { await gate; return engine.injectBody(body); };
        const adapter = createFakeAdapter({ fillsByOrder: { 'buy-1': singleFill } });

        const first = createImporter({ adapter, injectBody }).importBuy({ buyOrderId: 'buy-1', createBody: true });
        let bodiesWhenSecondSettled = null;
        const second = createImporter({ adapter, injectBody }).importBuy({ buyOrderId: 'buy-1', createBody: true })
          .then((result) => { bodiesWhenSecondSettled = engine.bodies.length; return result; });
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.equal(bodiesWhenSecondSettled, null, 'the second import must not report success while the first body is unpublished');
        release();
        const [a, b] = await Promise.all([first, second]);
        assert.equal(bodiesWhenSecondSettled, 1);

        assert.equal(a.success, true);
        assert.equal(b.success, true);
        assert.equal(engine.injected.length, 1, 'the second import waits for, then reuses, the first');
        assert.equal(b.alreadyImported, true);
        assert.equal(a.trade.bodyId, b.trade.bodyId);
        assert.equal(store.getAll().length, 1);
      });

      it('does not recreate a body that was saved, sold and retired before the interrupted intent resumed', async () => {
        const adapter = createFakeAdapter({ fillsByOrder: { 'buy-1': singleFill } });
        store.markTpPlaced = () => { throw new Error('process crashed (simulated)'); };
        await assert.rejects(createImporter({ adapter }).importBuy({ buyOrderId: 'buy-1', createBody: true }));
        const [savedBody] = savedBodies();

        // The engine starts, places the body's TP (placeBodyTp stamps
        // sellOrderId + bodyId), the TP fills, and the body is retired.
        coldReload();
        bookBodySale('buy-1', 'tp-1', savedBody.id);
        dropSavedBodies();

        const retried = await createImporter({ adapter }).importBuy({ buyOrderId: 'buy-1', createBody: true });

        assert.equal(retried.success, true);
        assert.equal(retried.alreadyImported, true);
        assert.equal(savedBodies().length, 0, 'sold inventory must never be resurrected');
        assert.equal(retried.trade.bodyId, savedBody.id);
        assert.equal(retried.trade.status, STATUS.TP_PENDING);
      });

      it('does not mistake a cycle-heuristic sellOrderId beside an optimistic bodyId for a retired body', async () => {
        const adapter = createFakeAdapter({ fillsByOrder: { 'buy-1': singleFill } });
        const importer = createImporter({ adapter });
        await importer.importBuy({ buyOrderId: 'buy-1', createBody: false });
        // Pre-#1022 optimistic stamp, plus recalculateCycles linking an
        // unrelated, non-body sell (with fills) onto the same buy.
        fillLedger.annotateFillsByOrderId('buy-1', { bodyId: 'body-never-saved', isBodyOwned: true, sellOrderId: 'cycle-sell' });
        fillLedger.ingestFill({ tradeId: 'cycle-sell-fill', orderId: 'cycle-sell', side: 'sell', size: 0.02, price: 105000, netFee: 0 }, null, { skipPersist: true, cycleId: null });
        fillLedger.persist();

        const replay = await importer.importBuy({ buyOrderId: 'buy-1', createBody: true });

        assert.equal(replay.success, false, 'unsold inventory must not be reported as managed');
        assert.equal(store.getAll()[0].status, STATUS.BUY_RECORDED);
      });

      it('does not treat another body\'s sale, linked by the cycle heuristic, as this buy\'s retirement', async () => {
        const adapter = createFakeAdapter({ fillsByOrder: { 'buy-1': singleFill } });
        store.markTpPlaced = () => { throw new Error('process crashed (simulated)'); };
        await assert.rejects(createImporter({ adapter }).importBuy({ buyOrderId: 'buy-1', createBody: true }));
        const [savedBody] = savedBodies();

        // The body is lost from regime-state.json, and recalculateCycles links
        // a sale booked by an UNRELATED body onto this still-unsold buy.
        coldReload();
        dropSavedBodies();
        fillLedger.annotateFillsByOrderId('buy-1', { sellOrderId: 'other-tp' });
        fillLedger.ingestFill({ tradeId: 'other-tp-fill', orderId: 'other-tp', side: 'sell', size: 0.02, price: 110000, netFee: 0 }, null, { skipPersist: true, cycleId: null });
        fillLedger.annotateFillsByOrderId('other-tp', { bodyId: 'body-unrelated', isBodyOwned: true, bodyPnl: 3 });
        fillLedger.persist();

        const retried = await createImporter({ adapter }).importBuy({ buyOrderId: 'buy-1', createBody: true });

        assert.equal(retried.success, true);
        assert.equal(savedBodies().length, 1, 'the unsold buy gets its body back');
        assert.equal(savedBodies()[0].id, savedBody.id);
        assert.equal(retried.trade.bodyId, savedBody.id);
      });

      it('rolls back an intent whose store write failed, so same-process recovery cannot publish it', async () => {
        const adapter = createFakeAdapter({ fillsByOrder: { 'buy-1': singleFill } });
        const realRename = fs.renameSync;
        let failNextStoreWrite = false;
        fs.renameSync = (from, to) => {
          if (failNextStoreWrite && String(to).endsWith('manual-trades.json')) {
            failNextStoreWrite = false;
            throw Object.assign(new Error('ENOSPC: manual-trades.json'), { code: 'ENOSPC' });
          }
          return realRename(from, to);
        };
        const realRecord = store.recordBodyIntent;
        store.recordBodyIntent = (...args) => { failNextStoreWrite = true; return realRecord(...args); };
        try {
          await assert.rejects(createImporter({ adapter }).importBuy({ buyOrderId: 'buy-1', createBody: true }), /ENOSPC/);
        } finally {
          fs.renameSync = realRename;
          store.recordBodyIntent = realRecord;
        }

        assert.equal(store.getAll()[0].bodyIntent, null, 'no in-memory intent without a durable one');
        assert.equal(savedBodies().length, 0, 'nothing was published');
        assert.deepEqual(await createImporter({ adapter }).recoverPendingBodyIntents(), []);

        const retried = await createImporter({ adapter }).importBuy({ buyOrderId: 'buy-1', createBody: true });
        assert.equal(retried.success, true);
        assert.equal(savedBodies().length, 1);
      });

      it('links an unconfirmed pre-#1022 import to the live merge survivor, not its stale body id', async () => {
        const adapter = createFakeAdapter({ fillsByOrder: { 'buy-1': singleFill } });
        const first = await createImporter({ adapter }).importBuy({ buyOrderId: 'buy-1', createBody: true });
        const staleId = first.trade.bodyId;
        // The body was absorbed into a survivor, and the trade predates intents.
        const stateFile = path.join(fundPaths.resolveFundDataDir(EXCHANGE, PAIR), 'regime-state.json');
        const state = readRegimeStateFile();
        state.position.celestialBodies[0].id = 'body-survivor';
        fs.writeFileSync(stateFile, JSON.stringify(state));
        store.getAll()[0].bodyIntent = null;
        store.persist();

        const replay = await createImporter({ adapter }).importBuy({ buyOrderId: 'buy-1', createBody: true });

        assert.equal(replay.success, true);
        assert.notEqual(staleId, 'body-survivor');
        assert.equal(replay.trade.bodyId, 'body-survivor');
        assert.equal(savedBodies().length, 1);
      });

      it('refuses success for pre-#1022 ownership that no saved body or sale backs', async () => {
        const adapter = createFakeAdapter({ fillsByOrder: { 'buy-1': singleFill } });
        const importer = createImporter({ adapter, injectBody: async () => assert.fail('must not guess a body') });
        await importer.importBuy({ buyOrderId: 'buy-1', createBody: false });
        // The old importer's optimistic stamp, left behind by a crash.
        fillLedger.annotateFillsByOrderId('buy-1', { bodyId: 'body-never-saved', isBodyOwned: true, isSatellite: true });
        fillLedger.persist();

        const replay = await importer.importBuy({ buyOrderId: 'buy-1', createBody: true });

        assert.equal(replay.success, false);
        assert.match(replay.error, /no saved body or closed-body evidence/);
        assert.equal(store.getAll()[0].status, STATUS.BUY_RECORDED, 'never TP_PENDING against a missing body');
        assert.equal(savedBodies().length, 0);

        // The old cold retry's output (TP_PENDING off the stamp) is not trusted either.
        store.markTpPlaced(store.getAll()[0].id, 'body-never-saved');
        const trade = store.getAll()[0];
        trade.bodyIntent = null;
        store.persist();
        const legacy = await importer.importBuy({ buyOrderId: 'buy-1', createBody: true });
        assert.equal(legacy.success, false);
      });

      it('keeps in-memory and reloaded pending body intents identical across non-finite values and undefined properties', async () => {
        const overflowingFills = [
          makeFill({ tradeId: 'overflow-1', orderId: 'buy-overflow', side: 'buy', price: 1, size: 1e308, fee: 0 }),
          makeFill({ tradeId: 'overflow-2', orderId: 'buy-overflow', side: 'buy', price: 1, size: 1e308, fee: 0 }),
        ];
        const adapter = createFakeAdapter({ fillsByOrder: { 'buy-overflow': overflowingFills } });

        // First attempt records the intent and tries immediate publication,
        // which fails so the intent stays pending on disk.
        let immediateBody = null;
        const first = await createImporter({
          adapter,
          injectBody: async (body) => {
            immediateBody = body;
            return { success: false, error: 'Engine not running' };
          },
        }).importBuy({ buyOrderId: 'buy-overflow', createBody: true });
        assert.equal(first.success, false);
        assert.ok(immediateBody, 'immediate publication attempted');

        const inMemoryIntentBody = store.getAll()[0].bodyIntent.body;

        // Cold restart reloads the JSON-persisted intent and replays it.
        coldReload();
        const reloadedIntentBody = store.getAll()[0].bodyIntent.body;
        assert.deepStrictEqual(inMemoryIntentBody, reloadedIntentBody);

        let recoveredBody = null;
        await createImporter({
          adapter,
          injectBody: async (body) => {
            recoveredBody = body;
            return { success: true, tpPlaced: true };
          },
        }).recoverPendingBodyIntents();
        assert.deepStrictEqual(immediateBody, recoveredBody);

        // Also verify recordBodyIntent directly normalizes undefined keys and non-finite numbers.
        const tradeId = store.getAll()[0].id;
        const recorded = store.recordBodyIntent(tradeId, {
          id: 'body-canonical',
          assetQty: Infinity,
          costBasis: NaN,
          optional: undefined,
          nested: { keep: 1, drop: undefined },
        });
        const directInMemory = recorded.bodyIntent.body;
        coldReload();
        assert.deepStrictEqual(directInMemory, store.getById(tradeId).bodyIntent.body);
        assert.equal('optional' in directInMemory, false);
        assert.equal('drop' in directInMemory.nested, false);
        assert.equal(directInMemory.assetQty, null);
        assert.equal(directInMemory.costBasis, null);
      });
    });

    it('requires a buyOrderId', async () => {
      const result = await createImporter({ adapter: createFakeAdapter() }).importBuy({});
      assert.deepEqual(result, { success: false, error: 'buyOrderId is required' });
    });

    // Issue #454: createBody selects ledger-only import vs. injecting/persisting
    // a body that may place a live TP order — a non-boolean must never reach
    // that branch, and rejection must leave no trace on disk (same ordering
    // contract importSell already follows for recoveryBuyPrice).
    for (const createBody of ['false', 'true', 0, 1, [], {}, null]) {
      it(`rejects a non-boolean createBody (${JSON.stringify(createBody)}) without touching the ledger or the store`, async () => {
        const adapter = createFakeAdapter({ fillsByOrder: { 'buy-1': buyFills } });
        const result = await createImporter({ adapter }).importBuy({ buyOrderId: 'buy-1', createBody });

        assert.equal(result.success, false);
        assert.equal(result.error, 'createBody must be a boolean');
        assert.equal(fillLedger.getFillCount(), 0);
        assert.equal(readManualTradesFile(), null);
        assert.equal(readRegimeStateFile(), null);
        // Validation short-circuits before the first fill fetch.
        assert.deepEqual(adapter.calls.getOrderFills, []);
      });
    }

    it('defaults omitted createBody to true (creates a body)', async () => {
      const adapter = createFakeAdapter({ fillsByOrder: { 'buy-1': buyFills } });
      const result = await createImporter({ adapter, injectBody: null }).importBuy({ buyOrderId: 'buy-1' });

      assert.equal(result.success, true);
      assert.equal(result.trade.status, STATUS.TP_PENDING);
      assert.ok(readRegimeStateFile(), 'a body was persisted');
    });
  });

  // -----------------------------------------------------------------------
  // Order identity: side, product and order id (issue #1023)
  // -----------------------------------------------------------------------
  describe('order identity validation (#1023)', () => {
    const idFill = (overrides = {}) => makeFill({ orderId: 'o', productId: 'BTC-USDC', ...overrides });
    const raw = (fillsByOrder, orders) => createFakeAdapter({ fillsByOrder, orders, stampIdentity: false });
    const assertUntouched = (adapter) => {
      assert.equal(fillLedger.getFillCount(), 0);
      assert.equal(readManualTradesFile(), null);
      assert.equal(readRegimeStateFile(), null);
      assert.deepEqual(adapter.calls.placeLimitBuy, []);
    };

    it('importBuy rejects an order whose fills are sells', async () => {
      const adapter = raw({ b: [idFill({ orderId: 'b', side: 'sell', size: 0.01, price: 2000 })] });
      const result = await createImporter({ adapter }).importBuy({ buyOrderId: 'b' });
      assert.equal(result.success, false);
      assert.match(result.error, /is a sell order, not a buy/);
      assertUntouched(adapter);
    });

    it('importBuy rejects another product on the same exchange', async () => {
      const adapter = raw({ b: [idFill({ orderId: 'b', productId: 'ETH-USDC' })] });
      const result = await createImporter({ adapter }).importBuy({ buyOrderId: 'b' });
      assert.equal(result.success, false);
      assert.match(result.error, /product ETH-USDC/);
      assertUntouched(adapter);
    });

    it('rejects a different quote currency (USD vs USDC)', async () => {
      const adapter = raw({ b: [idFill({ orderId: 'b', productId: 'BTC-USD' })] });
      const result = await createImporter({ adapter }).importBuy({ buyOrderId: 'b' });
      assert.equal(result.success, false);
      assertUntouched(adapter);
    });

    it('rejects a fill that belongs to a different order id', async () => {
      const adapter = raw({ b: [idFill({ orderId: 'other' })] });
      const result = await createImporter({ adapter }).importBuy({ buyOrderId: 'b' });
      assert.equal(result.success, false);
      assert.match(result.error, /belongs to order other/);
      assertUntouched(adapter);
    });

    it('importSell rejects buy fills before ledger, store or recovery buy', async () => {
      const adapter = raw({ s: [idFill({ orderId: 's', side: 'buy' })] });
      const result = await createImporter({ adapter }).importSell({ sellOrderId: 's', recoveryBuyPrice: '99000' });
      assert.equal(result.success, false);
      assert.match(result.error, /is a buy order, not a sell/);
      assertUntouched(adapter);
    });

    it('importSell rejects a linked existing buy that is a sell or another product', async () => {
      for (const orders of [
        { eb: { status: 'OPEN', side: 'SELL', productId: 'BTC-USDC' } },
        { eb: { status: 'OPEN', side: 'BUY', productId: 'ETH-USDC' } },
      ]) {
        const adapter = raw({ s: [idFill({ orderId: 's', side: 'sell' })] }, orders);
        const result = await createImporter({ adapter }).importSell({ sellOrderId: 's', existingBuyOrderId: 'eb' });
        assert.equal(result.success, false);
        assertUntouched(adapter);
      }
    });

    it('importPair with an invalid second leg leaves everything untouched', async () => {
      const adapter = raw({
        b: [idFill({ orderId: 'b', side: 'buy' })],
        s: [idFill({ orderId: 's', side: 'sell', productId: 'ETH-USDC' })],
      });
      const result = await createImporter({ adapter }).importPair({ buyOrderId: 'b', sellOrderId: 's' });
      assert.equal(result.success, false);
      assertUntouched(adapter);
    });

    it('importPair rejects swapped legs', async () => {
      const adapter = raw({
        b: [idFill({ orderId: 'b', side: 'sell' })],
        s: [idFill({ orderId: 's', side: 'buy' })],
      });
      const result = await createImporter({ adapter }).importPair({ buyOrderId: 'b', sellOrderId: 's' });
      assert.equal(result.success, false);
      assertUntouched(adapter);
    });

    it('a mixed batch with one wrong-identity fill ingests none', async () => {
      const adapter = raw({ b: [idFill({ orderId: 'b' }), idFill({ orderId: 'b', productId: 'ETH-USDC' })] });
      const result = await createImporter({ adapter }).importBuy({ buyOrderId: 'b' });
      assert.equal(result.success, false);
      assertUntouched(adapter);
    });

    it('fills missing identity are verified against order metadata', async () => {
      const bare = [makeFill({ tradeId: 'bare-1' })];
      const adapter = raw({ b: bare }, { b: { orderId: 'b', side: 'BUY', productId: 'BTC-USDC' } });
      const result = await createImporter({ adapter }).importBuy({ buyOrderId: 'b', createBody: false });
      assert.equal(result.success, true);
      assert.deepEqual(adapter.calls.getOrder, ['b']);
    });

    it('fills missing identity are rejected when metadata shows the wrong side or product', async () => {
      for (const meta of [
        { orderId: 'b', side: 'SELL', productId: 'BTC-USDC' },
        { orderId: 'b', side: 'BUY', productId: 'ETH-USDC' },
      ]) {
        const adapter = raw({ b: [makeFill({ tradeId: 'bare-1' })] }, { b: meta });
        const result = await createImporter({ adapter }).importBuy({ buyOrderId: 'b' });
        assert.equal(result.success, false);
        assertUntouched(adapter);
      }
    });

    it('fails closed when identity cannot be established', async () => {
      const bare = [makeFill({ tradeId: 'bare-1' })];
      const noMeta = raw({ b: bare }, { b: { status: 'FILLED' } });
      let result = await createImporter({ adapter: noMeta }).importBuy({ buyOrderId: 'b' });
      assert.equal(result.success, false);
      assert.match(result.error, /Cannot verify/);
      assertUntouched(noMeta);

      const throwing = raw({ b: bare });
      throwing.getOrder = async () => { throw new Error('boom'); };
      result = await createImporter({ adapter: throwing }).importBuy({ buyOrderId: 'b' });
      assert.equal(result.success, false);
      assert.match(result.error, /boom/);
      assertUntouched(throwing);
    });

    it('checkPendingBuy rejects filled fills of the wrong product without touching the ledger', async () => {
      const sellAdapter = createFakeAdapter({ fillsByOrder: { 'sell-1': [makeFill({ tradeId: 's1', side: 'sell', size: 0.002 })] } });
      const imported = await createImporter({ adapter: sellAdapter }).importSell({ sellOrderId: 'sell-1', recoveryBuyPrice: '99000' });
      assert.equal(imported.success, true);
      const tradeId = imported.trade.id;
      const before = fillLedger.getFillCount();

      const adapter = raw(
        { 'recovery-1': [idFill({ orderId: 'recovery-1', productId: 'ETH-USDC' })] },
        { 'recovery-1': { status: 'FILLED', completionPercentage: 100 } },
      );
      const result = await createImporter({ adapter }).checkPendingBuy({ tradeId });
      assert.equal(result.success, false);
      assert.equal(fillLedger.getFillCount(), before);
      assert.equal(store.getById(tradeId).status, STATUS.BUY_PENDING);
    });

    describe('product aliases per exchange', () => {
      /** @type {Array<[string, string, string[], string[]]>} */
      const cases = [
        ['coinbase', 'BTC-USDC', ['BTC-USDC', 'btc-usdc', 'BTC_USDC'], ['BTC-USD', 'ETH-USDC']],
        ['cryptocom', 'BTC-USDC', ['BTC_USDC', 'btc_usdc'], ['BTC_USD', 'BTC_USDT']],
        ['gemini', 'BTC-USDC', ['btcusd', 'BTCUSD'], ['btceur', 'ethusd']],
      ];
      for (const [exchange, fundProduct, accepted, rejected] of cases) {
        it(`${exchange}: accepts ${accepted.join(', ')} and rejects ${rejected.join(', ')}`, async () => {
          for (const productId of [...accepted, ...rejected]) {
            const adapter = raw({ b: [idFill({ orderId: 'b', productId })] });
            const importer = createImporter({ exchange, adapter, fundConfig: { productId: fundProduct } });
            const outcome = await importer.importPair({ buyOrderId: 'b', sellOrderId: 's' });
            // A matching buy product advances to the separate, unfilled sell.
            assert.match(outcome.error, rejected.includes(productId) ? /product / : /No fills found for sell order s/,
              `${exchange} ${productId}`);
          }
        });
      }
    });
  });

  describe('store record creation defaults and key sets', () => {
    const recoveryKeys = ['recoveryAttempts', 'lastCheck', 'recoveryIntent', 'recoveryIntentSeq'];

    it('addManualSell initializes shared defaults and sell-first recovery keys', () => {
      const sell = store.addManualSell({
        sellOrderId: 'sell-default-1',
        sellPrice: 105000,
        sellSize: 0.002,
        sellQuoteAmount: 210,
        sellTimestamp: 1700000000000,
        sellFillTradeIds: ['sf-1'],
      });

      assert.equal(sell.tradeType, 'sell_first');
      assert.equal(sell.status, STATUS.SELL_RECORDED);
      assert.equal(sell.sellOrderId, 'sell-default-1');
      assert.equal(sell.sellPrice, 105000);
      assert.equal(sell.sellSize, 0.002);
      assert.equal(sell.sellQuoteAmount, 210);
      assert.equal(sell.sellTimestamp, 1700000000000);
      assert.deepEqual(sell.sellFillTradeIds, ['sf-1']);
      assert.equal(sell.buyOrderId, null);
      assert.equal(sell.buyPrice, null);
      assert.equal(sell.buySize, null);
      assert.equal(sell.buyPlacedAt, null);
      assert.equal(sell.buyFilledAt, null);
      assert.deepEqual(sell.buyFillTradeIds, []);
      assert.equal(sell.bodyId, null);
      assert.equal(sell.bodyIntent, null);
      assert.equal(sell.note, '');
      assert.equal(sell.createdAt, sell.updatedAt);
      assert.deepEqual(sell.recoveryAttempts, []);
      assert.equal(sell.lastCheck, null);
      assert.equal(sell.recoveryIntent, null);
      assert.equal(sell.recoveryIntentSeq, 0);
      assert.equal(readManualTradesFile().trades.some((t) => t.id === sell.id), true);
    });

    it('addManualBuy initializes shared defaults and omits sell-first recovery keys', () => {
      const buy = store.addManualBuy({
        buyOrderId: 'buy-default-1',
        buyPrice: 95000,
        buySize: 0.003,
        buyQuoteAmount: 285,
        buyTimestamp: 1700000001000,
        buyFillTradeIds: ['bf-1'],
      });

      assert.equal(buy.tradeType, 'buy_first');
      assert.equal(buy.status, STATUS.BUY_RECORDED);
      assert.equal(buy.sellOrderId, null);
      assert.equal(buy.sellPrice, null);
      assert.equal(buy.sellSize, null);
      assert.equal(buy.sellQuoteAmount, null);
      assert.equal(buy.sellTimestamp, null);
      assert.deepEqual(buy.sellFillTradeIds, []);
      assert.equal(buy.buyOrderId, 'buy-default-1');
      assert.equal(buy.buyPrice, 95000);
      assert.equal(buy.buySize, 0.003);
      assert.equal(buy.buyPlacedAt, 1700000001000);
      assert.equal(buy.buyFilledAt, 1700000001000);
      assert.deepEqual(buy.buyFillTradeIds, ['bf-1']);
      assert.equal(buy.bodyId, null);
      assert.equal(buy.bodyIntent, null);
      assert.equal(buy.note, '');
      assert.equal(buy.createdAt, buy.updatedAt);
      for (const key of recoveryKeys) {
        assert.equal(key in buy, false, `buy_first record must not include ${key}`);
      }
      assert.equal(readManualTradesFile().trades.some((t) => t.id === buy.id), true);
    });

    it('addPairedTrade initializes both legs with shared defaults and omits sell-first recovery keys', () => {
      const paired = store.addPairedTrade(
        {
          buyOrderId: 'pair-buy-1',
          buyPrice: 96000,
          buySize: 0.004,
          buyQuoteAmount: 384,
          buyTimestamp: 1700000002000,
          buyFillTradeIds: ['pbf-1'],
        },
        {
          sellOrderId: 'pair-sell-1',
          sellPrice: 104000,
          sellSize: 0.004,
          sellQuoteAmount: 416,
          sellTimestamp: 1700000003000,
          sellFillTradeIds: ['psf-1'],
        },
        'paired note',
      );

      assert.equal(paired.tradeType, 'paired');
      assert.equal(paired.status, STATUS.COMPLETED);
      assert.equal(paired.sellOrderId, 'pair-sell-1');
      assert.equal(paired.sellPrice, 104000);
      assert.equal(paired.sellSize, 0.004);
      assert.equal(paired.sellQuoteAmount, 416);
      assert.equal(paired.sellTimestamp, 1700000003000);
      assert.deepEqual(paired.sellFillTradeIds, ['psf-1']);
      assert.equal(paired.buyOrderId, 'pair-buy-1');
      assert.equal(paired.buyPrice, 96000);
      assert.equal(paired.buySize, 0.004);
      assert.equal(paired.buyPlacedAt, 1700000002000);
      assert.equal(paired.buyFilledAt, 1700000002000);
      assert.deepEqual(paired.buyFillTradeIds, ['pbf-1']);
      assert.equal(paired.bodyId, null);
      assert.equal(paired.bodyIntent, null);
      assert.equal(paired.note, 'paired note');
      assert.equal(paired.createdAt, paired.updatedAt);
      for (const key of recoveryKeys) {
        assert.equal(key in paired, false, `paired record must not include ${key}`);
      }
      assert.equal(readManualTradesFile().trades.some((t) => t.id === paired.id), true);
    });
  });

  describe('parallel recovery sweeps', () => {
    it('recoverPendingRecoveryIntents bounds concurrency to 4, isolates errors, and preserves input order', async () => {
      const trades = Array.from({ length: 8 }, (_, idx) => {
        const trade = store.addManualSell({
          sellOrderId: `sell-par-${idx}`,
          sellPrice: 100000,
          sellSize: 0.001,
          sellQuoteAmount: 100,
          sellTimestamp: 1700000000000 + idx,
          sellFillTradeIds: [`sf-par-${idx}`],
        });
        store.recordRecoveryIntent(trade.id, { productId: PAIR, size: 0.001, price: 95000 });
        return store.getById(trade.id);
      });

      const expectedOrder = store.getPendingRecoveryIntents().map((t) => t.id);
      const byClientId = new Map(trades.map((t, idx) => [t.recoveryIntent.clientOrderId, { trade: t, idx }]));
      let inFlight = 0;
      let maxInFlight = 0;
      /** @type {Array<{idx: number, resolve: () => void}>} */
      const pendingLookups = [];

      const adapter = {
        ...createFakeAdapter(),
        findOrderByClientOrderId: async (clientOrderId) => {
          const entry = byClientId.get(clientOrderId);
          assert.ok(entry, `unexpected clientOrderId ${clientOrderId}`);
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          const { promise, resolve } = Promise.withResolvers();
          pendingLookups.push({ idx: entry.idx, resolve: () => resolve(undefined) });
          await promise;
          inFlight -= 1;
          if (entry.idx === 2) throw new Error('exchange timeout on item 2');
          if (entry.idx === 5) return null;
          return { orderId: `rec-ord-${entry.idx}`, status: 'OPEN', filledSize: 0 };
        },
      };

      const sweepPromise = createImporter({ adapter }).recoverPendingRecoveryIntents();
      for (let i = 0; i < 6; i++) await Promise.resolve();
      assert.equal(inFlight, 4, 'bounded concurrency limits active recovery lookups to 4');

      // Release active lookups in reverse order to prove output order matches input order, not completion order.
      while (pendingLookups.length > 0) {
        const next = pendingLookups.pop();
        if (next) next.resolve();
        await sleepTick();
      }

      const results = await sweepPromise;
      assert.equal(maxInFlight, 4);
      assert.deepEqual(results.map((r) => r.tradeId), expectedOrder);
      const byTradeId = new Map(results.map((r) => [r.tradeId, r]));
      assert.equal(byTradeId.get(trades[0].id)?.adopted, true);
      assert.equal(byTradeId.get(trades[0].id)?.orderId, 'rec-ord-0');
      assert.equal(byTradeId.get(trades[2].id)?.blocked, true);
      assert.match(String(byTradeId.get(trades[2].id)?.error), /exchange timeout on item 2/);
      assert.equal(byTradeId.get(trades[5].id)?.released, true);
      assert.equal(byTradeId.get(trades[7].id)?.adopted, true);
      assert.equal(byTradeId.get(trades[7].id)?.orderId, 'rec-ord-7');
    });

    it('recoverPendingBodyIntents bounds concurrency to 4, isolates errors, logs warnings, and preserves input order', async () => {
      const trades = Array.from({ length: 8 }, (_, idx) => {
        const buyOrderId = `buy-par-${idx}`;
        const trade = store.addManualBuy({
          buyOrderId,
          buyPrice: 95000,
          buySize: 0.002,
          buyQuoteAmount: 190,
          buyTimestamp: 1700000001000 + idx,
          buyFillTradeIds: [`bf-par-${idx}`],
        });
        store.recordBodyIntent(trade.id, {
          id: `body-par-${idx}`,
          tier: 'planet',
          buyOrderId,
          assetQty: 0.002,
          costBasis: 190,
          entryPrice: 95000,
        });
        return store.getById(trade.id);
      });

      const expectedOrder = store.getPendingBodyIntents().map((t) => t.buyOrderId);
      let inFlight = 0;
      let maxInFlight = 0;
      /** @type {Array<{idx: number, resolve: () => void}>} */
      const pendingInjects = [];
      /** @type {string[]} */
      const warnings = [];

      const injectBody = async (body) => {
        const idx = Number(body.id.replace('body-par-', ''));
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const { promise, resolve } = Promise.withResolvers();
        pendingInjects.push({ idx, resolve: () => resolve(undefined) });
        await promise;
        inFlight -= 1;
        if (idx === 1) throw new Error('inject threw on item 1');
        if (idx === 4) return { success: false, error: 'engine refused item 4' };
        return { success: true, tpPlaced: true };
      };

      const sweepPromise = createImporter({
        injectBody,
        logger: { info: () => {}, warn: (msg) => warnings.push(msg), error: () => {} },
      }).recoverPendingBodyIntents();

      for (let i = 0; i < 6; i++) await Promise.resolve();
      assert.equal(inFlight, 4, 'bounded concurrency limits active body recoveries to 4');

      // Release in reverse order to verify input index order is preserved.
      while (pendingInjects.length > 0) {
        const next = pendingInjects.pop();
        if (next) next.resolve();
        await sleepTick();
      }

      const results = await sweepPromise;
      assert.equal(maxInFlight, 4);
      assert.deepEqual(results.map((r) => r.buyOrderId), expectedOrder);
      const byBuyOrderId = new Map(results.map((r) => [r.buyOrderId, r]));
      assert.equal(byBuyOrderId.get(trades[0].buyOrderId)?.success, true);
      assert.equal(byBuyOrderId.get(trades[0].buyOrderId)?.bodyId, 'body-par-0');
      assert.equal(byBuyOrderId.get(trades[1].buyOrderId)?.success, false);
      assert.match(String(byBuyOrderId.get(trades[1].buyOrderId)?.error), /inject threw on item 1/);
      assert.equal(byBuyOrderId.get(trades[4].buyOrderId)?.success, false);
      assert.match(String(byBuyOrderId.get(trades[4].buyOrderId)?.error), /engine refused item 4/);
      assert.equal(byBuyOrderId.get(trades[7].buyOrderId)?.success, true);
      assert.equal(byBuyOrderId.get(trades[7].buyOrderId)?.bodyId, 'body-par-7');
      assert.equal(
        warnings.filter((w) => w.includes('recovery of buy buy-par-1') || w.includes('recovery of buy buy-par-4')).length,
        2,
        'failed body recoveries still emit warning logs',
      );
    });
  });
});
