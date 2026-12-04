// @ts-check
/**
 * issue #546 — the Simple-DCA routes dropped the fund pair they had just
 * validated.
 *
 * `POST /api/:exchange/trade` and `POST /api/:exchange/consolidate` resolved
 * `?pair=` (400 on an unknown fund), logged it, ran their pre-checks against
 * that fund's state — and then called a pair-blind domain function, so the
 * order landed on the exchange's DEFAULT fund. Nothing in the response
 * contradicted the UI.
 *
 * These tests drive the real route handlers with a stubbed dca-engine and pin
 * the wiring: the validated pair is forwarded, it is echoed back, and omitting
 * it rejects the request before attempting any work.
 *
 * Config I/O is mocked with the same two-file fs seam used by
 * tests/exchange-routes-lifecycle.test.js.
 */
const { describe, it, beforeEach, afterEach, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Keep config-utils' user override seam outside the checkout too. The route
// fixtures already redirect per-fund data in beforeEach; this root covers the
// mocked data/config.json path those handlers use for fund discovery.
const pathsModule = require('../src/paths');
const originalDataDir = pathsModule.DATA_DIR;
const configDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dca-routes-config-'));
pathsModule.DATA_DIR = configDataDir;
const configUtils = require('../src/config-utils');
const fundPaths = require('../src/fund-paths');
const dcaEngine = require('../src/dca-engine');
const orderManager = require('../src/order-manager');

const EXCHANGE_ROUTES = require.resolve('../src/routes/exchange-routes');

const BASE_CONFIG_FILE = path.join(__dirname, '..', 'config.json');
const USER_CONFIG_FILE = path.join(configDataDir, 'config.json');

const realFs = {
  existsSync: fs.existsSync.bind(fs),
  readFileSync: fs.readFileSync.bind(fs),
  statSync: fs.statSync.bind(fs),
  mkdirSync: fs.mkdirSync.bind(fs),
  rmSync: fs.rmSync.bind(fs),
};

const DEFAULT_PAIR = 'BTC-USDC';
const OTHER_PAIR = 'ETH-USDC';

// simpleDcaEnabled gates both routes; without it they short-circuit with 400.
const BASE_CONFIG = {
  global: { simpleDcaEnabled: true },
  exchanges: {
    coinbase: {
      pairs: {
        [DEFAULT_PAIR]: { productId: DEFAULT_PAIR, enabled: true, dryRun: false },
        [OTHER_PAIR]: { productId: OTHER_PAIR, enabled: true, dryRun: false },
      },
    },
  },
};

const createFakeApp = () => {
  const handlers = {};
  const register = (method) => (route, handler) => { handlers[`${method} ${route}`] = handler; };
  return { handlers, get: register('GET'), put: register('PUT'), patch: register('PATCH'), post: register('POST'), delete: register('DELETE') };
};

const createRes = () => ({
  statusCode: 200, body: null,
  status(code) { this.statusCode = code; return this; },
  json(payload) { this.body = payload; return this; },
});

const invoke = async (app, key, req = {}) => {
  const res = createRes();
  await app.handlers[key]({ body: {}, params: {}, query: {}, ...req }, res, (err) => { throw err; });
  return res;
};

/** @type {string} */
let tempRoot;
/** @type {Object} */
let originals;
/** @type {Array<{fn: string, exchange: string, pair: string|undefined, orderIds: unknown}>} */
let engineCalls;
/** @type {ReturnType<typeof createFakeApp>} */
let app;
/** @type {Object|null} Scripted retryFailedSell result (null = success) */
let retryResult = null;

/** A fund's pending sells, so the consolidate route's own pre-check passes. */
const seedPendingOrders = (pair, count) => {
  const dir = path.join(tempRoot, 'coinbase', pair);
  realFs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
    initialAllocation: 1000,
    totalAllocated: 0,
    usdcFundSize: 1000,
    orders: Array.from({ length: count }, (_, i) => ({
      orderId: `sell-${pair}-${i}`,
      buyOrderId: `buy-${pair}-${i}`,
      status: 'pending',
      sellQuantity: 0.01,
    })),
  }));
};

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dca-routes-fund-'));
  engineCalls = [];

  originals = {
    getExchangeDataDir: fundPaths.getExchangeDataDir,
    runIntervalCycle: dcaEngine.runIntervalCycle,
    executeConsolidation: dcaEngine.executeConsolidation,
    reconcilePlacementIntent: dcaEngine.reconcilePlacementIntent,
    retryFailedSell: dcaEngine.retryFailedSell,
  };

  fundPaths.getExchangeDataDir = (exchange) => {
    const dir = path.join(tempRoot, exchange);
    realFs.mkdirSync(dir, { recursive: true });
    return dir;
  };

  configUtils._resetConfigCacheForTests();
  mock.method(fs, 'existsSync', (filePath) => (filePath === BASE_CONFIG_FILE ? true
    : filePath === USER_CONFIG_FILE ? false
      : realFs.existsSync(filePath)));
  mock.method(fs, 'readFileSync', (filePath, ...rest) => (filePath === BASE_CONFIG_FILE
    ? JSON.stringify(BASE_CONFIG)
    : realFs.readFileSync(filePath, ...rest)));
  let mtime = 0;
  mock.method(fs, 'statSync', (filePath) => (filePath === BASE_CONFIG_FILE
    ? { mtimeMs: ++mtime, mode: 0o600 }
    : realFs.statSync(filePath)));

  // The engine's own fund routing is covered by
  // tests/dca-engine-pair-scoping.test.js; here we only care what the route
  // hands it, and that the fund it reports comes back out.
  dcaEngine.runIntervalCycle = async (exchange, pair) => {
    engineCalls.push({ fn: 'runIntervalCycle', exchange, pair, orderIds: undefined });
    return { status: 'success', exchange, pair: pair ?? null };
  };
  dcaEngine.executeConsolidation = async (exchange, pair, orderIds) => {
    engineCalls.push({ fn: 'executeConsolidation', exchange, pair, orderIds });
    return { success: true, pair: pair ?? null, consolidatedCount: 2 };
  };
  dcaEngine.reconcilePlacementIntent = async (exchange, pair, intentId, action) => {
    engineCalls.push({ fn: 'reconcilePlacementIntent', exchange, pair, orderIds: [intentId, action] });
    return { success: true };
  };
  dcaEngine.retryFailedSell = async (exchange, pair, buyOrderId) => {
    engineCalls.push({ fn: 'retryFailedSell', exchange, pair, orderIds: [buyOrderId] });
    return retryResult ?? { success: true, pair: pair ?? null, buyOrderId, sellOrder: { orderId: 'sell-1' } };
  };
  retryResult = null;

  // exchange-routes destructures the engine's entry points at require time.
  delete require.cache[EXCHANGE_ROUTES];
  app = createFakeApp();
  require('../src/routes/exchange-routes')(app, {
    exchangeIPCMap: { coinbase: { request: async () => ({ success: true }) } },
    ...require('../src/shared-utils'),
  });
});

describe('GET /api/:exchange/summary strategy routing', () => {
  for (const strategy of ['fixed', 'fibonacci']) {
    it(`reports live ${strategy} DCA balances, orders, history and schedule for the selected fund`, async () => {
      const fund = BASE_CONFIG.exchanges.coinbase.pairs[OTHER_PAIR];
      fund.dcaStrategy = strategy;
      fund.totalAllocation = 1000;
      try {
        seedPendingOrders(DEFAULT_PAIR, 2);
        const dir = path.join(tempRoot, 'coinbase', OTHER_PAIR);
        fs.mkdirSync(dir, { recursive: true });
        const state = {
          initialAllocation: 1000, totalAllocated: 200, totalIntervalsRun: 2,
          usdcFundSize: 900, assetReserves: 0.002, outstandingOrdersAsset: 0.009,
          outstandingOrdersUSDC: 110, totalFees: 3, totalRebates: 1, netFees: 2,
          orders: strategy === 'fixed' ? [{ orderId: 'selected-sell', status: 'pending',
            buyQuantity: 0.01, buyCostBasis: 100, sellQuantity: 0.009, holdbackAsset: 0.001 }] : [],
          ...(strategy === 'fibonacci' ? { fibPosition: 3, fibActiveSellOrderId: 'selected-fib-sell', fibCumulativeCost: 100, fibCumulativeAsset: 0.01 } : {}),
        };
        fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state));
        // An irrelevant, unreadable regime snapshot must not block a DCA read.
        fs.writeFileSync(path.join(dir, 'regime-state.json'), '{broken');
        const history = [
          ['Type', 'BTC Amount', 'USDC Amount', 'Net Fees'],
          [strategy === 'fixed' ? 'BUY' : 'FIB_BUY', 0.02, -200, 1],
          [strategy === 'fixed' ? 'SELL_FILLED' : 'FIB_SELL_FILLED', -0.009, 100, 1],
        ].map(row => row.join('\t')).join('\n') + '\n';
        fs.writeFileSync(path.join(dir, 'transactions.tsv'), history);
        const before = fs.readFileSync(path.join(dir, 'state.json'), 'utf8');

        const res = await invoke(app, 'GET /api/:exchange/summary', {
          params: { exchange: 'coinbase' }, query: { pair: OTHER_PAIR },
        });
        assert.equal(res.statusCode, 200);
        assert.equal(res.body.state.usdcFundSize, 900);
        assert.equal(res.body.state.assetReserves, 0.002);
        assert.equal(res.body.state.outstandingOrdersAsset, 0.009);
        assert.equal(res.body.stats.pendingOrders, 1);
        assert.equal(res.body.stats.totalBuys, 1);
        assert.equal(res.body.stats.totalSells, 1);
        assert.equal(res.body.stats.totalBought, 200);
        assert.equal(res.body.stats.totalSold, 100);
        assert.equal(res.body.stats.totalFees, 3);
        assert.equal(res.body.stats.allocationRemaining, 800);
        assert.equal(res.body.stats.intervalsRun, 2);
        assert.equal(res.body.stats.realizedProfit, null, 'unsupported DCA realized P&L must not be fabricated as zero');
        if (strategy === 'fixed') assert.equal(res.body.costBasis.pendingCostBasis, 90);
        else assert.equal(res.body.costBasis, null, 'unsupported Fibonacci holdings costs must not use a lifetime average');
        assert.equal(res.body.nextTrade.enabled, true);
        assert.ok(Number.isFinite(Date.parse(res.body.nextTrade.nextTradeTime)));
        assert.ok(res.body.nextTrade.nextTradeAmount > 0);
        if (strategy === 'fibonacci') assert.equal(res.body.nextTrade.nextTradeAmount, 30);
        assert.equal(res.body.transactions.length, 2);
        assert.equal(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'), before, 'summary reads never persist state');
      } finally {
        delete fund.dcaStrategy;
        delete fund.totalAllocation;
      }
    });
  }

  for (const globalDca of [true, false]) {
    it(`keeps regime data authoritative when ${globalDca ? 'the fund selects regime' : 'Simple DCA is disabled'}`, async () => {
      const fund = BASE_CONFIG.exchanges.coinbase.pairs[OTHER_PAIR];
      BASE_CONFIG.global.simpleDcaEnabled = globalDca;
      fund.dcaStrategy = globalDca ? 'regime' : 'fixed';
      try {
        const dir = path.join(tempRoot, 'coinbase', OTHER_PAIR);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'state.json'), '{broken');
        fs.writeFileSync(path.join(dir, 'regime-state.json'), JSON.stringify({
          position: { depositedCapital: 432, cyclesCompleted: 3 }, regime: {},
        }));
        const res = await invoke(app, 'GET /api/:exchange/summary', {
          params: { exchange: 'coinbase' }, query: { pair: OTHER_PAIR },
        });
        assert.deepEqual(Object.keys(res.body).sort(), ['config', 'exchange', 'regimeDefaults'],
          'regime summary serves only the Config tab payload');
        assert.equal(res.body.state, undefined);
        assert.equal(res.body.stats, undefined);
        assert.equal(res.body.costBasis, undefined);
        assert.equal(res.body.nextTrade, undefined);
        assert.equal(res.body.transactions, undefined);
        assert.ok(res.body.config, 'config is present for the Config tab');
        assert.ok(res.body.regimeDefaults, 'regimeDefaults is present (#1983)');
      } finally {
        BASE_CONFIG.global.simpleDcaEnabled = true;
        delete fund.dcaStrategy;
      }
    });
  }
});

afterEach(() => {
  mock.restoreAll();
  fundPaths.getExchangeDataDir = originals.getExchangeDataDir;
  dcaEngine.runIntervalCycle = originals.runIntervalCycle;
  dcaEngine.executeConsolidation = originals.executeConsolidation;
  dcaEngine.reconcilePlacementIntent = originals.reconcilePlacementIntent;
  dcaEngine.retryFailedSell = originals.retryFailedSell;
  delete require.cache[EXCHANGE_ROUTES];
  configUtils._resetConfigCacheForTests();
  realFs.rmSync(tempRoot, { recursive: true, force: true });
});

after(() => {
  pathsModule.DATA_DIR = originalDataDir;
  fs.rmSync(configDataDir, { recursive: true, force: true });
});

describe('POST /api/:exchange/trade fund routing (issue #546)', () => {
  it('forwards the validated pair to the engine and echoes it back', async () => {
    const res = await invoke(app, 'POST /api/:exchange/trade', {
      params: { exchange: 'coinbase' },
      query: { pair: OTHER_PAIR },
    });

    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(engineCalls, [{ fn: 'runIntervalCycle', exchange: 'coinbase', pair: OTHER_PAIR, orderIds: undefined }]);
    assert.equal(res.body.pair, OTHER_PAIR, 'the response must name the fund that was traded');
    assert.equal(res.body.trigger, 'manual');
  });

  it('refuses to change either fund when no pair is given', async () => {
    const res = await invoke(app, 'POST /api/:exchange/trade', { params: { exchange: 'coinbase' } });

    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.body, { success: false, error: 'pair is required' });
    assert.deepEqual(engineCalls, []);
  });

  it('rejects an unknown fund before anything is placed', async () => {
    const res = await invoke(app, 'POST /api/:exchange/trade', {
      params: { exchange: 'coinbase' },
      query: { pair: 'DOGE-USDC' },
    });

    assert.equal(res.statusCode, 400);
    assert.deepEqual(engineCalls, []);
  });
});

describe('POST /api/:exchange/sync fund routing', () => {
  it('records a nondefault fund sell in that fund transaction log and state', async () => {
    seedPendingOrders(DEFAULT_PAIR, 1);
    seedPendingOrders(OTHER_PAIR, 1);
    const defaultStateFile = path.join(tempRoot, 'coinbase', DEFAULT_PAIR, 'state.json');
    const beforeDefault = fs.readFileSync(defaultStateFile, 'utf8');
    const orderId = `sell-${OTHER_PAIR}-0`;
    mock.method(orderManager, 'checkFilledOrders', async (orders) => {
      assert.deepEqual(orders.map(order => order.orderId), [orderId]);
      return [{ orderId, filledSize: 0.01, averageFilledPrice: 3000, fillValue: 30, netProceeds: 30 }];
    });

    const res = await invoke(app, 'POST /api/:exchange/sync', {
      params: { exchange: 'coinbase' }, query: { pair: OTHER_PAIR },
    });

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.pair, OTHER_PAIR);
    assert.equal(res.body.filledOrders, 1);
    assert.equal(fs.existsSync(path.join(tempRoot, 'coinbase', DEFAULT_PAIR, 'transactions.tsv')), false);
    const history = fs.readFileSync(path.join(tempRoot, 'coinbase', OTHER_PAIR, 'transactions.tsv'), 'utf8');
    assert.match(history, /SELL_FILLED/);
    assert.ok(history.includes(orderId));
    const state = JSON.parse(fs.readFileSync(path.join(tempRoot, 'coinbase', OTHER_PAIR, 'state.json'), 'utf8'));
    assert.equal(state.orders[0].status, 'filled');
    assert.equal(fs.readFileSync(defaultStateFile, 'utf8'), beforeDefault);
  });
});

describe('POST /api/:exchange/consolidate fund routing (issue #546)', () => {
  it('consolidates the validated fund when the body carries no orderIds', async () => {
    // The shipped Dashboard posts `{}`; the fund selector is the only thing
    // standing between the operator and another fund's resting orders.
    seedPendingOrders(DEFAULT_PAIR, 3);
    seedPendingOrders(OTHER_PAIR, 2);

    const res = await invoke(app, 'POST /api/:exchange/consolidate', {
      params: { exchange: 'coinbase' },
      query: { pair: OTHER_PAIR },
      body: {},
    });

    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(engineCalls, [{ fn: 'executeConsolidation', exchange: 'coinbase', pair: OTHER_PAIR, orderIds: undefined }]);
    assert.equal(res.body.pair, OTHER_PAIR);
  });

  it('refuses when the SELECTED fund is short of pending orders, even if another fund has enough', async () => {
    seedPendingOrders(DEFAULT_PAIR, 5);
    seedPendingOrders(OTHER_PAIR, 1);

    const res = await invoke(app, 'POST /api/:exchange/consolidate', {
      params: { exchange: 'coinbase' },
      query: { pair: OTHER_PAIR },
      body: {},
    });

    assert.equal(res.statusCode, 400);
    assert.match(res.body.error, /found 1/);
    assert.deepEqual(engineCalls, [], 'no fund may have its resting orders cancelled');
  });

  it('refuses to change either fund when no pair is given', async () => {
    seedPendingOrders(DEFAULT_PAIR, 2);

    const res = await invoke(app, 'POST /api/:exchange/consolidate', {
      params: { exchange: 'coinbase' },
      body: {},
    });

    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.body, { success: false, error: 'pair is required' });
    assert.deepEqual(engineCalls, []);
  });
});

describe('POST /api/:exchange/consolidate simpleDcaEnabled + orderIds validation (issue #686)', () => {
  it('returns 400 and calls executeConsolidation zero times when simpleDcaEnabled is false', async () => {
    seedPendingOrders(DEFAULT_PAIR, 3);
    BASE_CONFIG.global.simpleDcaEnabled = false;
    try {
      const res = await invoke(app, 'POST /api/:exchange/consolidate', {
        params: { exchange: 'coinbase' },
        query: { pair: DEFAULT_PAIR },
        body: {},
      });

      assert.equal(res.statusCode, 400);
      assert.equal(res.body.success, false);
      assert.equal(res.body.error, 'Simple DCA is disabled. Use Regime engine.');
      assert.deepEqual(engineCalls, []);
    } finally {
      BASE_CONFIG.global.simpleDcaEnabled = true;
    }
  });

  it('rejects a non-array orderIds (e.g. a string) with 400 instead of substring-matching it', async () => {
    seedPendingOrders(DEFAULT_PAIR, 3);

    const res = await invoke(app, 'POST /api/:exchange/consolidate', {
      params: { exchange: 'coinbase' },
      query: { pair: DEFAULT_PAIR },
      body: { orderIds: 'abc' },
    });

    assert.equal(res.statusCode, 400);
    assert.equal(res.body.success, false);
    assert.equal(res.body.error, 'orderIds must be an array of order id strings');
    assert.deepEqual(engineCalls, []);
  });

  it('forwards a valid orderIds array unchanged', async () => {
    seedPendingOrders(DEFAULT_PAIR, 3);

    const res = await invoke(app, 'POST /api/:exchange/consolidate', {
      params: { exchange: 'coinbase' },
      query: { pair: DEFAULT_PAIR },
      body: { orderIds: [`sell-${DEFAULT_PAIR}-0`, `sell-${DEFAULT_PAIR}-1`] },
    });

    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(engineCalls, [{
      fn: 'executeConsolidation',
      exchange: 'coinbase',
      pair: DEFAULT_PAIR,
      orderIds: [`sell-${DEFAULT_PAIR}-0`, `sell-${DEFAULT_PAIR}-1`],
    }]);
  });
});

describe('POST /api/:exchange/reconcile-placement-intent fund routing (issue #546)', () => {
  it('reconciles against the named fund (intents are stored per fund)', async () => {
    const res = await invoke(app, 'POST /api/:exchange/reconcile-placement-intent', {
      params: { exchange: 'coinbase' },
      query: { pair: OTHER_PAIR },
      body: { intentId: 'intent-1', action: 'discard' },
    });

    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(engineCalls[0].pair, OTHER_PAIR);
    assert.equal(res.body.pair, OTHER_PAIR);
  });

  it('rejects an unknown fund', async () => {
    const res = await invoke(app, 'POST /api/:exchange/reconcile-placement-intent', {
      params: { exchange: 'coinbase' },
      query: { pair: 'DOGE-USDC' },
      body: { intentId: 'intent-1', action: 'discard' },
    });

    assert.equal(res.statusCode, 400);
    assert.deepEqual(engineCalls, []);
  });
});

describe('POST /api/:exchange/retry-failed-sell (issue #1035)', () => {
  const retry = (req) => invoke(app, 'POST /api/:exchange/retry-failed-sell', { params: { exchange: 'coinbase' }, query: { pair: DEFAULT_PAIR }, ...req });

  it('forwards the validated fund and buy id, and echoes the fund back', async () => {
    const res = await retry({ query: { pair: OTHER_PAIR }, body: { buyOrderId: 'buy-7' } });

    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(engineCalls, [{ fn: 'retryFailedSell', exchange: 'coinbase', pair: OTHER_PAIR, orderIds: ['buy-7'] }]);
    assert.equal(res.body.pair, OTHER_PAIR);
    assert.equal(res.body.success, true);
  });

  it('keeps the Simple DCA gate', async () => {
    BASE_CONFIG.global.simpleDcaEnabled = false;
    try {
      const res = await retry({ body: { buyOrderId: 'buy-7' } });
      assert.equal(res.statusCode, 400);
      assert.equal(res.body.error, 'Simple DCA is disabled. Use Regime engine.');
      assert.deepEqual(engineCalls, []);
    } finally {
      BASE_CONFIG.global.simpleDcaEnabled = true;
    }
  });

  it('rejects an unconfigured fund and a missing buy id before reaching the engine', async () => {
    assert.equal((await retry({ query: { pair: 'DOGE-USDC' }, body: { buyOrderId: 'buy-7' } })).statusCode, 400);
    assert.equal((await retry({ body: {} })).statusCode, 400);
    assert.equal((await retry({ body: { buyOrderId: ['buy-7'] } })).statusCode, 400);
    assert.deepEqual(engineCalls, []);
  });

  it('is blocked by the gateway maintenance guard like every other mutating route', () => {
    const maintenance = require('../src/restore-maintenance');
    maintenance.beginMaintenance('test restore');
    try {
      const res = createRes();
      let reachedRoute = false;
      maintenance.maintenanceGuard({ method: 'POST', path: '/coinbase/retry-failed-sell' }, res, () => { reachedRoute = true; });
      assert.equal(res.statusCode, 503);
      assert.equal(res.body.code, 'maintenance-in-progress');
      assert.equal(reachedRoute, false);
    } finally {
      maintenance.endMaintenance();
    }
  });

  it('maps engine refusals to distinct statuses and passes the reconciliation identity through', async () => {
    retryResult = { success: false, code: 'placement_unresolved', intentId: 'intent-9', clientOrderId: 'coid-9', error: 'unresolved' };
    let res = await retry({ body: { buyOrderId: 'buy-7' } });
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.intentId, 'intent-9');
    assert.equal(res.body.clientOrderId, 'coid-9');

    retryResult = { success: false, code: 'not_failed', status: 'pending', error: 'covered' };
    assert.equal((await retry({ body: { buyOrderId: 'buy-7' } })).statusCode, 409);
    retryResult = { success: false, code: 'not_found', error: 'missing' };
    assert.equal((await retry({ body: { buyOrderId: 'buy-7' } })).statusCode, 404);
    retryResult = { success: false, code: 'sell_rejected', error: 'INSUFFICIENT_FUND' };
    res = await retry({ body: { buyOrderId: 'buy-7' } });
    assert.equal(res.statusCode, 502);
    assert.equal(res.body.error, 'INSUFFICIENT_FUND');
    retryResult = { success: false, code: 'dry_run', error: 'dry run' };
    assert.equal((await retry({ body: { buyOrderId: 'buy-7' } })).statusCode, 400);
  });
});

describe('GET /api/:exchange/status failed sells (issue #1035)', () => {
  it('lists sell_failed rows from the fund state even with no pending sells', async () => {
    const dir = path.join(tempRoot, 'coinbase', OTHER_PAIR);
    realFs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
      initialAllocation: 1000,
      totalAllocated: 100,
      usdcFundSize: 900,
      orders: [{
        orderId: null,
        buyOrderId: 'buy-failed-1',
        buyPrice: 3000,
        buyQuantity: 0.03,
        sellQuantity: 0.027,
        status: 'sell_failed',
        sellFailedReason: 'Failed to place sell order after 3 attempts: INSUFFICIENT_FUND',
      }],
    }));

    const res = await invoke(app, 'GET /api/:exchange/status', { params: { exchange: 'coinbase' }, query: { pair: OTHER_PAIR } });

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.failedSells.length, 1);
    assert.equal(res.body.failedSells[0].buyOrderId, 'buy-failed-1');
    assert.equal(res.body.failedSells[0].buyQuantity, 0.03);
    assert.match(res.body.failedSells[0].sellFailedReason, /INSUFFICIENT_FUND/);
  });
});
