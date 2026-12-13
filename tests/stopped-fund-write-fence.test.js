// @ts-check
/**
 * Stopped-fund ledger writes vs the passive fill consumer (issue #3057).
 *
 * Drives the real IPC handlers, market-data registry and service, fill ledger
 * and manual-trade importer. Only the exchange adapter and the service's WS
 * start are faked.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');

const { registerRegimeIpcHandlers } = require('../src/ipc/regime-ipc-handlers');
const { IPC_CHANNELS } = require('../src/ipc/ipc-protocol');
const { createStoppedFundWriteFence } = require('../src/engine/stopped-fund-write-fence');
const { createMarketDataService } = require('../src/engine/market-data-service');
const { createMarketDataRegistry } = require('../src/engine/market-data-registry');
const { createFillLedger, getFillLedgerPath } = require('../src/ledger/fill-ledger');
const { createManualTradeImporter } = require('../src/ledger/manual-trade-import');
const { createManualTradeStore } = require('../src/ledger/manual-trade-store');
const { fundKey, fundLabel } = require('../src/shared-utils');
const { drainPendingWrites } = require('../src/storage/pending-writes');
const { deferred } = require('./helpers/deferred');

const EXCHANGE = 'coinbase';
const PAIR = 'BTC-USDC';
const silentLogger = () => ({ info: () => {}, warn: () => {}, error: () => {} });
const flush = () => new Promise((resolve) => setImmediate(resolve));

const createFence = (overrides = {}) => createStoppedFundWriteFence({
  regimeEngines: new Map(), fundKey, fundLabel, logger: silentLogger,
  fenceMarketDataService: async () => ({ drained: true }),
  startMarketDataService: async () => ({ success: true }),
  invalidateStandaloneLedger: () => {},
  isStartInFlight: () => false, isStopInFlight: () => false, convertingFunds: new Set(),
  isDcaImportPending: () => false,
  ...overrides,
});

const fill = (orderId, side) => ({
  tradeId: `${orderId}-trade`, orderId, productId: PAIR, side,
  price: 100000, size: 0.001, commission: 0.1, totalCommission: 0.1, tradeTime: new Date().toISOString(),
});

const adapter = {
  getOrder: async (orderId) => ({ orderId, productId: PAIR, side: 'buy', status: 'FILLED', completionPercentage: 100 }),
  getOrderFills: async (orderId) => [fill(orderId, orderId === 'tp-1' ? 'sell' : 'buy')],
};

/** A real service that loads the ledger on start without opening a feed. */
const createPassiveService = () => {
  const service = createMarketDataService(EXCHANGE, PAIR);
  return {
    ...service,
    start: async () => {
      service._test.injectFillLedger(createFillLedger(EXCHANGE, PAIR, PAIR));
      service._test.injectProductId(PAIR);
      service._test.injectAdapter(adapter);
      service.trackOrder('tp-1', { type: 'body_tp', price: 100000, size: 0.001, status: 'open' });
      return { success: true };
    },
  };
};

describe('stopped-fund ledger write fence (issue #3057)', () => {
  it('keeps imported rows when a tracked order fills after a manual import', async () => {
    const registry = createMarketDataRegistry({ createMarketDataService: createPassiveService, isSupported: () => true, serviceKey: fundKey });
    await registry.startMarketDataService(EXCHANGE, PAIR);
    const handlers = new Map();
    const store = createManualTradeStore(EXCHANGE, PAIR);
    registerRegimeIpcHandlers({ onRequest: (channel, handler) => handlers.set(channel, handler) }, {
      regimeEngines: new Map(), resolvePair: (_exchange, pair) => pair, fundKey, logger: silentLogger,
      getAdapter: () => adapter,
      getActiveLedger: () => createFillLedger(EXCHANGE, PAIR, PAIR),
      getManualTradeStore: () => store,
      getFundConfig: () => ({ productId: PAIR }),
      createManualTradeImporter,
      stoppedFundWrites: createFence({
        fenceMarketDataService: registry.fenceMarketDataService,
        startMarketDataService: registry.startMarketDataService,
      }),
    });

    const imported = await handlers.get(IPC_CHANNELS.REGIME_MANUAL_TRADE_BUY)({ buyOrderId: 'manual-buy', createBody: false }, EXCHANGE, PAIR);
    assert.equal(imported.success, true, imported.error);
    await flush();
    await registry.getMarketDataService(EXCHANGE, PAIR)._test.handleOrderUpdate(
      { orderId: 'tp-1', status: 'FILLED', filledSize: 0.001, averageFilledPrice: 100000, totalFees: 0.1 });

    const rows = JSON.parse(fs.readFileSync(getFillLedgerPath(EXCHANGE, PAIR), 'utf8'));
    assert.deepEqual(rows.map((row) => row.orderId).sort(), ['manual-buy', 'tp-1']);
    registry.stopAllMarketDataServices();
  });

  it('logs, without rejecting, an order update whose ingest throws', async () => {
    const service = createMarketDataService(EXCHANGE, PAIR);
    service._test.injectProductId(PAIR);
    service._test.injectAdapter(adapter);
    service._test.injectFillLedger({
      ingestFill: () => { throw new Error('ledger broke'); },
      persist: () => {},
      getFillsForOrder: () => [],
    });
    service.trackOrder('tp-1', { type: 'body_tp', price: 100000, size: 0.001, status: 'open' });
    const update = { orderId: 'tp-1', status: 'FILLED', filledSize: 0.001 };

    // The raw handler rejects; the callback wired to the WS feed must not.
    await assert.rejects(service._test.handleOrderUpdate(update), /ledger broke/);
    await assert.doesNotReject(service._test.onOrderUpdate(update));
    service.stop();
  });

  it('refuses a second write for the fund until the first ends, rather than queueing it', async () => {
    const gate = deferred();
    const fence = createFence();
    const untouched = () => assert.fail('must not write');

    const first = fence.run(EXCHANGE, PAIR, 'recalculate', async () => { await gate.promise; return 1; });
    assert.equal(fence.isWriting(fundKey(EXCHANGE, PAIR)), true);
    const second = await fence.run(EXCHANGE, PAIR, 'recalculate', untouched);
    assert.equal(second.retryable, true);
    gate.resolve(undefined);

    assert.equal(await first, 1);
    assert.equal(fence.isWriting(fundKey(EXCHANGE, PAIR)), false);
  });

  it('restarts the consumer once work that outlived the drain finishes', async () => {
    const settled = deferred();
    const events = [];
    const fence = createFence({
      fenceMarketDataService: async () => ({ drained: false, settled: settled.promise }),
      startMarketDataService: async () => { events.push('restart'); return { success: true }; },
    });

    const result = await fence.run(EXCHANGE, PAIR, 'recalculate', () => assert.fail('must not write'));
    assert.equal(result.retryable, true);
    assert.deepEqual(events, []);
    settled.resolve(undefined);
    await flush();
    assert.deepEqual(events, ['restart']);
  });

  it('lets a Stop join a write admitted on a running engine', async () => {
    const gate = deferred();
    const fence = createFence({ regimeEngines: new Map([[fundKey(EXCHANGE, PAIR), {}]]) });
    const write = fence.run(EXCHANGE, PAIR, 'recalculate', () => gate.promise);
    const mine = (entry) => entry.label === `engine-ledger-write:${fundLabel(EXCHANGE, PAIR)}`;

    assert.equal((await drainPendingWrites(5, mine)).drained, false);
    gate.resolve(undefined);
    assert.equal((await drainPendingWrites(1000, mine)).drained, true);
    await write;
  });

  it('writes directly on a running engine, and refuses while the files are not free', async () => {
    const regimeEngines = new Map([[fundKey(EXCHANGE, PAIR), {}]]);
    const untouched = () => assert.fail('must not fence or write');
    const running = createFence({ regimeEngines, fenceMarketDataService: untouched });
    assert.equal(await running.run(EXCHANGE, PAIR, 'recalculate', () => 'direct'), 'direct');

    for (const fence of [
      createFence({ regimeEngines, isStopInFlight: () => true, fenceMarketDataService: untouched }),
      createFence({ isStartInFlight: () => true, fenceMarketDataService: untouched }),
      createFence({ convertingFunds: new Set([fundKey(EXCHANGE, PAIR)]), fenceMarketDataService: untouched }),
      createFence({ isDcaImportPending: () => true, fenceMarketDataService: untouched }),
    ]) {
      const result = await fence.run(EXCHANGE, PAIR, 'recalculate', untouched);
      assert.equal(result.success, false);
      assert.equal(result.retryable, true);
    }
  });
});
