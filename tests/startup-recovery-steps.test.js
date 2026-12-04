// @ts-check
// Characterize public startup ordering and retention before extracting its steps (#1006).
const { describe, it, after, mock } = require('node:test');
const assert = require('node:assert/strict');

const { createIsolatedDataDir } = require('./test-data-dir');
const isolatedData = createIsolatedDataDir('cm-startup-recovery-steps-test');

// The size optimizer persists per-pair into the SHARED data/config.json, so a
// throwaway pair would register itself as a real fund. Neutralize BEFORE
// regime-engine is required — it destructures updateRegimeConfig at load.
const configUtils = require('../src/config-utils');
const originalUpdateRegimeConfig = configUtils.updateRegimeConfig;
configUtils.updateRegimeConfig = () => {};

// regime-engine's connectWebSocket() calls a REAL createWebSocketFeed(...) —
// stub it BEFORE requiring regime-engine (which destructures it at load) so
// start() never attempts a real network connection.
const websocketFeedModule = require('../src/websocket-feed');
const originalCreateWebSocketFeed = websocketFeedModule.createWebSocketFeed;
websocketFeedModule.createWebSocketFeed = () => ({ connect: () => {}, disconnect: () => {} });

const { createRegimeEngine } = require('../src/regime-engine');

const engines = [];
after(async () => {
  // start() schedules production setInterval timers (state save, metrics,
  // reconcile) that _test.clearTimers() does not touch (it only clears the
  // ttlTimers dedup set) — only stop() clears those, in its finally block.
  // Without this the process never goes idle and the run hangs.
  for (const eng of engines) {
    await eng.stop().catch(() => {});
    eng._test.clearTimers();
  }
  configUtils.updateRegimeConfig = originalUpdateRegimeConfig;
  websocketFeedModule.createWebSocketFeed = originalCreateWebSocketFeed;
  isolatedData.cleanup();
});

/**
 * Minimal adapter covering everything a clean (no position, no open orders)
 * engine start() touches, plus the per-test overrides that drive the
 * terminal-saved-entry catch-up path under test.
 * @param {Object} over
 * @returns {Object}
 */
const makeAdapter = (over = {}) => ({
  getProductDetails: async () => ({ baseMinSize: '0.0001', baseIncrement: '0.00000001', quoteIncrement: '0.01' }),
  getCurrentPrice: async () => 2000,
  getOpenOrders: async () => [],
  getAccountBalance: async () => ({ available: 0, hold: 0 }),
  getOrder: async () => ({ status: 'OPEN', filledSize: 0 }),
  getOrderFills: async () => [],
  loadCredentials: () => ({ apiKey: 'test', apiSecret: 'test' }),
  ...over,
});

const makeEngine = (pair, adapter, executor = {}, config = {}, storedRegime = {}) => {
  const eng = createRegimeEngine('coinbase', pair, { dryRun: false, productId: pair, regime: storedRegime }, {});
  Object.assign(eng._getConfig(), config);
  eng._test.setAdapter(makeAdapter(adapter));
  eng._test.setOrderExecutor({
    setPriceIncrement: () => {},
    getPendingCounts: () => ({ total: 0 }),
    getOrderPlacedAt: () => null,
    isLadderOrder: () => false,
    restorePendingOrder: () => {},
    markSettled: () => {},
    checkPendingOrderFills: async () => ({ polled: 0, filled: 0, cancelled: 0 }),
    handleOrderFill: () => {},
    cancelBodyTpOrder: async () => ({ cancelled: true }),
    placeBodyTpOrder: async () => ({ success: true, orderId: 'tp-1' }),
    removeBodyTracking: () => {},
    exportState: () => ({}),
    cancelAllEntries: async () => {},
    cancelAllLadderOrders: async () => {},
    cancelTpOrder: async () => ({ cancelled: true }),
    handleOrderCancel: () => {},
    ...executor,
  });
  engines.push(eng);
  return eng;
};

const fs = require('node:fs');
const path = require('node:path');
const { tradeEvents } = require('../src/trade-events');
const savedRow = (orderId, extra = {}) => ({
  orderId, price: 2000, assetQty: 0.01, sizeUsdc: 20, placedAt: Date.now() - 60000, ...extra,
});
const openRow = (orderId, filledSize = 0) => ({
  ...savedRow(orderId), side: 'BUY', status: 'OPEN', size: 0.01 - filledSize,
  originalSize: 0.01, filledSize, filledValue: filledSize * 2000, averageFilledPrice: 2000,
});
const persistedPosition = (pair) => JSON.parse(fs.readFileSync(
  path.join(isolatedData.fundDir('coinbase', pair), 'regime-state.json'), 'utf8',
)).position;

describe('startup recovery step boundaries (#1006)', () => {
  it('clamps the fill-drift sweep to its floor and warns at public startup (#1134)', async () => {
    const warnings = [];
    const intervals = [];
    const realSetInterval = global.setInterval;
    const warn = mock.method(console, 'warn', message => warnings.push(message));
    const timer = mock.method(global, 'setInterval', (callback, delay, ...args) => {
      intervals.push(delay);
      return realSetInterval(callback, delay, ...args);
    });
    const eng = makeEngine('__startup_drift_floor__', {
      capabilities: { fillReconciliation: true },
    }, {}, { fillDriftSweepMs: 1 });
    const disabled = makeEngine('__startup_drift_disabled__', {
      capabilities: { fillReconciliation: true },
    }, {}, { fillDriftSweepMs: 0 });
    try {
      assert.equal((await disabled.start()).success, true);
      const baselineIntervals = intervals.splice(0);
      await disabled.stop();
      assert.equal((await eng.start()).success, true);
      const warning = warnings.find(message => message.includes('fillDriftSweepMs 1ms'));
      assert.ok(warning, 'startup must explain the configured sweep was clamped');
      assert.match(warning, /below the 60000ms floor — using the floor/);
      assert.match(warning, /"configured":1,"applied":60000/);
      assert.deepEqual(intervals.sort((a, b) => a - b),
        [...baselineIntervals, 60000].sort((a, b) => a - b),
        'enabling drift adds exactly one 60-second timer to ordinary startup');
      assert.ok(!intervals.includes(1), 'no rate-limit-exhausting timer');
    } finally {
      await eng.stop();
      await disabled.stop();
      eng._test.clearTimers();
      disabled._test.clearTimers();
      timer.mock.restore();
      warn.mock.restore();
    }
  });

  it('restores and books a mixed snapshot sequentially before restoring its ladder', async () => {
    const pair = '__startup_steps_mixed__';
    const calls = [];
    const openOrders = [openRow('saved', 0.004), openRow('corrective'), openRow('manual'),
      openRow('ladder'), openRow('partial-orphan', 0.003), openRow('clean-orphan')];
    const eng = makeEngine(pair, {
      getOpenOrders: async () => { calls.push('open'); return openOrders; },
      getOrderFills: async (id) => {
        calls.push(`fills:${id}`);
        return [{ tradeId: `${id}-fill`, orderId: id, side: 'buy',
          size: id === 'saved' ? 0.004 : 0.003, price: 2000, netFee: 0,
          tradeTime: new Date().toISOString() }];
      },
      cancelOrder: async (id) => { calls.push(`cancel:${id}`); return { success: true }; },
    }, {
      restorePendingOrder: (id, opts) => calls.push(`restore:${opts.type}:${id}`),
      handleOrderFill: (id) => calls.push(`book:${id}`),
    });
    const dir = isolatedData.fundDir('coinbase', pair);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'pending-corrective-buys.json'), JSON.stringify([
      { buyOrderId: 'corrective' }, { buyOrderId: 'clean-orphan', filled: true },
    ]));
    fs.writeFileSync(path.join(dir, 'manual-trades.json'), JSON.stringify({ trades: [
      { buyOrderId: 'manual', status: 'buy_pending' },
      { buyOrderId: 'clean-orphan', status: 'completed' },
    ] }));
    const pos = eng._getPositionState();
    pos.pendingEntryOrders = [savedRow('saved')];
    pos.pendingLadderOrders = [savedRow('ladder', { ladderIndex: 0 })];
    pos.ladderActive = true;
    const onTrade = event => {
      if (event.type === 'buy_filled') calls.push(`book:${event.data.assetAmount}`);
    };
    tradeEvents.on('trade', onTrade);
    try {
      assert.equal((await eng.start()).success, true);
    } finally {
      tradeEvents.off('trade', onTrade);
    }
    assert.deepEqual(calls, ['open', 'open', 'restore:entry:saved', 'fills:saved', 'book:0.004',
      'restore:entry:partial-orphan', 'fills:partial-orphan', 'book:0.003',
      'cancel:clean-orphan', 'restore:ladder_entry:ladder']);
    const live = eng._getPositionState();
    assert.deepEqual(live.pendingEntryOrders.map(e => e.orderId), ['saved', 'partial-orphan']);
    for (const position of [live, persistedPosition(pair)]) {
      const pending = position.pendingEntryOrders;
      assert.ok(Math.abs(pending[0].assetQty - 0.006) < 1e-9);
      assert.equal(pending[0].sizeUsdc, 12);
      assert.ok(Math.abs(pending[1].assetQty - 0.007) < 1e-9);
      assert.equal(pending[1].sizeUsdc, 14);
      assert.deepEqual(position.pendingLadderOrders.map(o => o.orderId), ['ladder']);
      const bookedIds = position.celestialBodies.flatMap(b => b.sourceOrderIds);
      assert.deepEqual([...new Set(bookedIds)].sort(), ['partial-orphan', 'saved']);
    }
  });

  for (const invalidFile of [null, 'pending-corrective-buys.json', 'manual-trades.json']) {
    it(`continues independent exclusion reads when ${invalidFile || 'both files are missing'}`, async () => {
      const pair = `__startup_steps_files_${invalidFile || 'missing'}__`;
      const cancelled = [];
      const eng = makeEngine(pair, {
        getOpenOrders: async () => [openRow('corrective'), openRow('manual')],
        cancelOrder: async id => { cancelled.push(id); return { success: true }; },
      });
      const dir = isolatedData.fundDir('coinbase', pair);
      fs.mkdirSync(dir, { recursive: true });
      if (invalidFile) {
        fs.writeFileSync(path.join(dir, 'pending-corrective-buys.json'),
          invalidFile === 'pending-corrective-buys.json' ? '{broken' : '[{"buyOrderId":"corrective"}]');
        fs.writeFileSync(path.join(dir, 'manual-trades.json'),
          invalidFile === 'manual-trades.json' ? '{broken' : '{"trades":[{"buyOrderId":"manual","status":"buy_pending"}]}');
      }
      assert.equal((await eng.start()).success, true);
      assert.deepEqual(cancelled, invalidFile === 'pending-corrective-buys.json' ? ['corrective']
        : invalidFile === 'manual-trades.json' ? ['manual'] : ['corrective', 'manual']);
    });
  }

  it('prefetches saved statuses concurrently and retains unresolved entries and ladder rungs for retry', async () => {
    const pair = '__startup_steps_unknown__';
    const reads = [];
    const waits = [];
    const eng = makeEngine(pair, {
      getOrder: id => {
        reads.push(id);
        return new Promise((resolve, reject) => {
          const release = () => {
            if (id.endsWith('reject')) reject(new Error('lookup unavailable'));
            else resolve(id.endsWith('null') ? null : { status: 'OPEN', filledSize: 0 });
          };
          // Bound a failed characterization too: sequential or missing status
          // reads must fail the assertion without stranding start()/cleanup.
          const timeout = setTimeout(release, 1000);
          waits.push(() => { clearTimeout(timeout); release(); });
        });
      },
    });
    const pos = eng._getPositionState();
    pos.pendingEntryOrders = ['entry-reject', 'entry-null', 'entry-open'].map(id => savedRow(id));
    pos.pendingLadderOrders = ['ladder-reject', 'ladder-null', 'ladder-open'].map((id, i) => savedRow(id, { ladderIndex: i }));
    pos.ladderActive = true;
    const started = eng.start();
    // Drain each concurrent batch only after all three lookups were initiated.
    for (const expected of [['entry-reject', 'entry-null', 'entry-open'], ['ladder-reject', 'ladder-null', 'ladder-open']]) {
      for (let tick = 0; waits.length < 3 && tick < 100; tick++) {
        await new Promise(resolve => setImmediate(resolve));
      }
      assert.equal(waits.length, 3, 'all status reads start before any booking continues');
      assert.deepEqual(reads.slice(-3), expected);
      waits.splice(0).forEach(release => release());
    }
    assert.equal((await started).success, true);
    for (const position of [eng._getPositionState(), persistedPosition(pair)]) {
      assert.deepEqual(position.pendingEntryOrders.map(o => o.orderId), ['entry-reject', 'entry-null', 'entry-open']);
      assert.deepEqual(position.pendingLadderOrders.map(o => o.orderId), ['ladder-reject', 'ladder-null', 'ladder-open']);
      assert.equal(position.ladderActive, true);
    }
  });

  it('subtracts only a committed open-entry tranche after booking throws', async () => {
    const pair = '__startup_steps_postcommit__';
    const eng = makeEngine(pair, {
      getOpenOrders: async () => [openRow('saved', 0.004)],
      getOrderFills: async () => [{ tradeId: 'saved-fill', orderId: 'saved', side: 'buy',
        size: 0.004, price: 2000, netFee: 0, tradeTime: new Date().toISOString() }],
    });
    eng._getPositionState().pendingEntryOrders = [savedRow('saved')];
    let threwAfterCommit = false;
    const onTrade = event => {
      if (event.type !== 'buy_filled') return;
      threwAfterCommit = true;
      throw new Error('trade notification failed after commitment');
    };
    tradeEvents.on('trade', onTrade);
    try {
      assert.equal((await eng.start()).success, true);
    } finally {
      tradeEvents.off('trade', onTrade);
    }
    assert.equal(threwAfterCommit, true);
    for (const position of [eng._getPositionState(), persistedPosition(pair)]) {
      assert.ok(Math.abs(position.pendingEntryOrders[0].assetQty - 0.006) < 1e-9);
      assert.equal(position.pendingEntryOrders[0].sizeUsdc, 12);
      assert.ok(Math.abs(position.celestialBodies[0].assetQty - 0.004) < 1e-9);
    }
  });

  it('subtracts only a committed open ladder-rung tranche after booking throws (issue #2572)', async () => {
    const pair = '__startup_steps_postcommit_ladder__';
    const eng = makeEngine(pair, {
      getOpenOrders: async () => [openRow('rung', 0.004)],
      getOrderFills: async () => [{ tradeId: 'rung-fill', orderId: 'rung', side: 'buy',
        size: 0.004, price: 2000, netFee: 0, tradeTime: new Date().toISOString() }],
    });
    const pos = eng._getPositionState();
    pos.ladderActive = true;
    pos.pendingLadderOrders = [savedRow('rung', { ladderIndex: 0 })];
    let threwAfterCommit = false;
    const onTrade = event => {
      if (event.type !== 'buy_filled') return;
      threwAfterCommit = true;
      throw new Error('trade notification failed after commitment');
    };
    tradeEvents.on('trade', onTrade);
    try {
      assert.equal((await eng.start()).success, true);
    } finally {
      tradeEvents.off('trade', onTrade);
    }
    assert.equal(threwAfterCommit, true);
    for (const position of [eng._getPositionState(), persistedPosition(pair)]) {
      assert.ok(Math.abs(position.pendingLadderOrders[0].assetQty - 0.006) < 1e-9);
      assert.equal(position.pendingLadderOrders[0].sizeUsdc, 12);
      assert.ok(Math.abs(position.celestialBodies[0].assetQty - 0.004) < 1e-9);
    }
  });
});

// Pin the saved-state/exchange handoff through start(), before later startup
// phases reprice or place orders. A failed price read stops at that public
// dependency boundary and must leave the durable saved position untouched.
describe('startup recovered position reconciliation', () => {
  const { saveRegimeState } = require('../src/regime-state-store');

  it('starts successfully and warns once when stored settings disabled celestial bodies', async (t) => {
    const warnings = t.mock.method(console, 'warn', () => {});
    const eng = makeEngine('__startup_retired_celestial__', {}, {}, {}, { celestialEnabled: false });

    assert.equal((await eng.start()).success, true);
    assert.equal(warnings.mock.calls.filter(({ arguments: [message] }) =>
      message.includes('Enable Celestial Bodies setting was removed')).length, 1);
    await eng.stop();
  });

  for (const scenario of [
    { name: 'completed cycle keeps reserves outside the active position', buys: false, owned: false, active: false },
    { name: 'legacy current-cycle buys override a stale completed snapshot', buys: true, owned: false, active: true },
    { name: 'body-owned buys restore the cycle limit despite the retired setting', buys: true, owned: true, active: true,
      storedRegime: { celestialEnabled: false } },
  ]) {
    it(scenario.name, async () => {
      const pair = `__startup_position_${scenario.owned}_${scenario.buys}__`;
      const priceFailure = new Error('price read unavailable after recovery');
      const eng = makeEngine(pair, {
        getCurrentPrice: async () => { throw priceFailure; },
      }, {}, {}, scenario.storedRegime);
      const ledger = eng.getFillLedger();
      ledger.startNewCycle();
      if (scenario.buys) {
        // Two execution rows are still ONE buy for the per-cycle limit.
        for (const tradeId of ['partial-1', 'partial-2']) {
          ledger.ingestFill({ tradeId, orderId: 'entry', side: 'buy',
            price: '2000', size: '0.005', tradeTime: new Date().toISOString() });
        }
        if (scenario.owned) ledger.annotateFillsByOrderId('entry', { isBodyOwned: true, bodyId: 'saved-body' });
      }
      const saved = { ...eng._getPositionState(), totalAsset: 0, cyclesCompleted: 3,
        cycleBuys: 99, activeCycleId: ledger.getCurrentCycleId(),
        activeTpOrderId: 'saved-tp', lastTpPrice: 2050,
        lastEntryPrice: 1900, lastEntryTime: 1234, anchorPrice: 1800,
        originalCapital: 1000 };
      saveRegimeState(saved, null, 'coinbase', null, null, pair);
      const statePath = path.join(isolatedData.fundDir('coinbase', pair), 'regime-state.json');
      const durableBefore = fs.readFileSync(statePath, 'utf8');
      // The startup position is the ledger's current-cycle rebuild. Pin the
      // merge rules against fixed rebuilt values on the first (startup) call.
      const rebuild = ledger.rebuildPositionFromFills;
      let rebuilds = 0;
      ledger.rebuildPositionFromFills = (...args) => {
        const rebuilt = rebuild(...args);
        if (rebuilds++ > 0) return rebuilt;
        assert.equal(ledger.getCurrentCycleId(), saved.activeCycleId, 'durable boundary restored before the rebuild');
        return { ...rebuilt, totalAsset: 0.01, totalCostBasis: 20, avgCostBasis: 2000,
          cycleBuys: 7, lastEntryPrice: 0, lastEntryTime: 5678, anchorPrice: 0 };
      };
      await assert.rejects(eng.start(), err => err === priceFailure);
      const position = eng._getPositionState();
      assert.equal(position.totalAsset, scenario.active ? 0.01 : 0);
      assert.equal(position.totalCostBasis, scenario.active ? 20 : 0);
      assert.equal(position.avgCostBasis, scenario.active ? 2000 : 0);
      assert.equal(position.cycleBuys, scenario.active ? 1 : 0, 'ledger count overrides both saved and rebuilt counters');
      assert.equal(position.cyclesCompleted, 3);
      assert.equal(position.activeTpOrderId, 'saved-tp');
      assert.equal(position.lastTpPrice, 2050);
      assert.equal(position.lastEntryPrice, 1900, 'zero rebuilt price preserves saved price');
      assert.equal(position.lastEntryTime, 5678, 'nonzero rebuilt time supersedes saved time');
      assert.equal(position.anchorPrice, 1800);
      assert.equal(position.originalCapital, 1000);
      await eng.stop();
      assert.equal(fs.readFileSync(statePath, 'utf8'), durableBefore, 'failed startup must not persist a partial recovery');
    });
  }
});

describe('startup stale orders and cycle accounting', () => {
  for (const retainUnknown of [true, false]) {
    it(`cleans stale orders sequentially and ${retainUnknown ? 'retains unresolved IDs' : 'removes an exhausted retry list'}`, async () => {
      const pair = `__startup_stale_${retainUnknown}__`;
      const calls = [];
      const eng = makeEngine(pair, {
        cancelOrder: async id => {
          calls.push(`cancel:${id}`);
          if (id === 'cancelled-now') return { success: true };
          throw new Error('cancellation unavailable');
        },
        getOrder: async id => {
          calls.push(`status:${id}`);
          return id === 'unknown' ? null : { status: id === 'still-open' ? 'OPEN' : id.toUpperCase() };
        },
      });
      eng._getPositionState()._cancelOnStartup = ['cancelled-now', 'filled', 'cancelled', 'expired', 'failed', 'rejected',
        ...(retainUnknown ? ['still-open', 'unknown', 'future-status'] : [])];

      assert.equal((await eng.start()).success, true);
      assert.deepEqual(calls, ['cancel:cancelled-now', 'cancel:filled', 'status:filled',
        'cancel:cancelled', 'status:cancelled', 'cancel:expired', 'status:expired',
        'cancel:failed', 'status:failed', 'cancel:rejected', 'status:rejected',
        ...(retainUnknown ? ['cancel:still-open', 'status:still-open', 'cancel:unknown', 'status:unknown', 'cancel:future-status', 'status:future-status'] : [])]);
      for (const position of [eng._getPositionState(), persistedPosition(pair)]) {
        if (retainUnknown) assert.deepEqual(position._cancelOnStartup, ['still-open', 'unknown', 'future-status']);
        else assert.equal(Object.hasOwn(position, '_cancelOnStartup'), false);
      }
    });
  }

  it('keeps a stale rejected order until its partial execution reaches the ledger', async () => {
    const pair = '__startup_stale_partial__';
    const eng = makeEngine(pair, {
      cancelOrder: async () => ({ success: false }),
      getOrder: async () => ({ status: 'REJECTED', filledSize: 0.001 }),
    });
    eng.getFillLedger().ingestFill({ tradeId: 'seen', orderId: 'accounted', side: 'sell',
      price: '2000', size: '0.001', tradeTime: new Date().toISOString() });
    eng._getPositionState()._cancelOnStartup = ['accounted', 'unaccounted'];
    assert.equal((await eng.start()).success, true);
    assert.deepEqual(persistedPosition(pair)._cancelOnStartup, ['unaccounted']);
  });

  for (const originalCapital of [500, 0]) {
    it(`restores completed cycles and the earliest APY date with original capital ${originalCapital}`, async () => {
      const pair = `__startup_accounting_${originalCapital}__`;
      const eng = makeEngine(pair, {}, {}, { maxUsdcDeployed: 2500 });
      const ledger = eng.getFillLedger();
      const earliest = Date.UTC(2025, 0, 1);
      ledger.startNewCycle();
      ledger.ingestFill({ tradeId: 'accounting-buy', orderId: 'accounting-entry', side: 'buy',
        price: '2000', size: '0.01', tradeTime: new Date(earliest).toISOString() });
      ledger.ingestFill({ tradeId: 'accounting-sell', orderId: 'accounting-tp', side: 'sell',
        price: '2100', size: '0.009', tradeTime: new Date(earliest + 60000).toISOString() });
      ledger.startNewCycle();
      Object.assign(eng._getPositionState(), { engineStartTime: earliest + 120000, originalCapital });

      assert.equal((await eng.start()).success, true);
      for (const position of [eng._getPositionState(), persistedPosition(pair)]) {
        assert.equal(position.cyclesCompleted, 1);
        assert.equal(position.engineStartTime, earliest);
        assert.equal(position.initialCapital, 2500);
        assert.equal(position.originalCapital, originalCapital || 2500);
      }
    });
  }
});
