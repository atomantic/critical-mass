// @ts-check
//
// Issue #1613 (seam 1): synthetic coverage reconciliation — matching a real
// exchange execution against the terminal order-status fallback row that
// stood in for it — lives in src/ledger/fill-ledger-synthetic-coverage.js. The
// planners are pure over the ledger's fills; the mutators take the ledger's
// maps and sets explicitly. createFillLedger keeps the same ingestFill
// behavior and the same `_test.reconcileSyntheticCoverage` hook.
//
// The transcript digest below was produced by the pre-extraction ledger (main
// before this change) over the same scenarios, so the extraction is held to
// byte-identical results, rows, indexes, correction journals and handler
// calls. The scenarios cover: replace with a residual, replace with a buy
// correction that re-costs a linked body sell, preserve with an excess
// tranche, preserve across rows with differing annotations (identity-only
// journaling onto the coverage row), sell replace with a P&L correction, sell
// preserve over mixed booking states, the legacy synthetic tradeId shapes, a
// reload between executions, and a failed publication rolling memory back.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const fundPaths = require('../src/config/fund-paths');
const coverage = require('../src/ledger/fill-ledger-synthetic-coverage');

const EXPECTED_TRANSCRIPT_DIGEST = '7979282095cbc9ea76e28977b532f6bbd042b91f68312202c52cac4de27788e8';

const originalGetExchangeDataDir = fundPaths.getExchangeDataDir;
/** @type {string} */
let tmpDir;
before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fill-ledger-synthetic-coverage-test-'));
  fundPaths.getExchangeDataDir = (exchange) => {
    const dir = path.join(tmpDir, exchange);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };
});
after(() => {
  fundPaths.getExchangeDataDir = originalGetExchangeDataDir;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const TRADE_TIME = '2026-10-17T00:00:00.000Z';
const NOW = 1792195200000;

const exec = (tradeId, orderId, side, size, price, extra = {}) => ({
  tradeId, orderId, side, size, price, fee: size * 2, netFee: size * 2, tradeTime: TRADE_TIME, ...extra,
});
const synthetic = (tradeId, orderId, side, size, price, extra = {}) =>
  exec(tradeId, orderId, side, size, price, { syntheticCoverage: { orderId }, ...extra });

/**
 * Run every scenario against a fresh ledger module and record everything the
 * coverage seam can influence.
 */
const runTranscript = () => {
  const transcript = [];
  const { createFillLedger, getFillLedgerPath } = require('../src/ledger/fill-ledger');
  const open = (name) => {
    const ledger = createFillLedger(name);
    const handled = [];
    ledger.setBuyCorrectionHandler(correction => handled.push({ buy: structuredClone(correction) }));
    ledger.setSellCorrectionHandler(correction => handled.push({ sell: structuredClone(correction) }));
    return { ledger, handled };
  };
  const snapshot = (name, ledger, handled, orderIds, tradeIds) => {
    for (const orderId of new Set([...orderIds, ...ledger.getAllFills().map(fill => fill.orderId)])) {
      assert.deepEqual(ledger.getFillsForOrder(orderId),
        ledger.getAllFills().filter(fill => fill.orderId === orderId).sort((a, b) => a.timestamp - b.timestamp),
        `${name}: order index must match canonical rows for ${orderId}`);
    }
    return {
      name,
      fills: ledger.getAllFills(),
      sizes: orderIds.map(id => ledger.getRecordedSizeForOrder(id)),
      processed: tradeIds.map(id => ledger.hasProcessedTrade(id)),
      currentCycle: ledger.getCurrentCycleFills().map(f => f.tradeId),
      handled,
      derived: ledger.computeRealizedFromCyclePairs(),
    };
  };
  const step = (ledger, data, options) => {
    const reported = { ...data, quoteAmount: data.size * data.price, rebate: 0 };
    let plan = null;
    try {
      plan = JSON.parse(JSON.stringify(ledger._test.reconcileSyntheticCoverage(reported)));
    } catch (err) {
      plan = { error: err.message };
    }
    let result;
    try {
      result = JSON.parse(JSON.stringify(ledger.ingestFill(data, null, options)));
    } catch (err) {
      result = { error: err.message };
    }
    transcript.push({ plan, result });
  };

  // 1. Buy replace: partial (leaves a residual), then a re-priced remainder
  // whose buy correction re-costs the linked body sell.
  {
    const { ledger, handled } = open('buy-replace');
    ledger.startNewCycle();
    ledger.ingestFill(synthetic('synthetic-b1', 'b1', 'buy', 0.02, 2000));
    ledger.annotateFillsByOrderId('b1', { bodyId: 'body-1', isBodyOwned: true,
      consumedBy: { 'sell-x': 0.01 }, sellOrderId: 'sell-x' });
    ledger.ingestFill(exec('sell-x-1', 'sell-x', 'sell', 0.01, 2200));
    ledger.commitSellBooking('sell-x', { bodyPnl: 1.5, bodyCostBasis: 20.02,
      bodyBtcQty: 0.01, bodyHoldbackAsset: 0, bodyId: 'body-1' }, { soldSize: 0.01 });
    step(ledger, exec('real-b1-a', 'b1', 'buy', 0.01, 2000), { cycleId: null });
    step(ledger, exec('real-b1-b', 'b1', 'buy', 0.01, 2100), { cycleId: null });
    transcript.push(snapshot('buy-replace', ledger, handled, ['b1', 'sell-x'],
      ['synthetic-b1', 'real-b1-a', 'real-b1-b']));
  }

  // 2. Buy preserve: a re-priced execution crossing total coverage books
  // only the excess as a new tranche.
  {
    const { ledger, handled } = open('buy-preserve');
    ledger.startNewCycle();
    ledger.ingestFill(synthetic('synthetic-b2', 'b2', 'buy', 0.02, 2000, {
      syntheticCoverage: { orderId: 'b2', cumulativeQuantity: 0.02, cumulativeQuote: 40, cumulativeFees: 0.04 },
    }));
    step(ledger, exec('real-b2', 'b2', 'buy', 0.03, 2050));
    transcript.push(snapshot('buy-preserve', ledger, handled, ['b2'], ['synthetic-b2', 'real-b2']));
  }

  // 3. Buy preserve across two coverage rows with differing annotations:
  // identity-only (journal lands on the coverage row), then a remainder,
  // then an excess after coverage is exhausted.
  {
    const { ledger, handled } = open('buy-mixed');
    ledger.startNewCycle();
    ledger.ingestFill(synthetic('synthetic-b3-0.01', 'b3', 'buy', 0.01, 2000));
    ledger.ingestFill(synthetic('synthetic-b3-0.02', 'b3', 'buy', 0.01, 2000));
    ledger.updateFillCycleId('synthetic-b3-0.01', 'cycle-9');
    step(ledger, exec('real-b3-a', 'b3', 'buy', 0.015, 2010));
    step(ledger, exec('real-b3-b', 'b3', 'buy', 0.005, 2000));
    step(ledger, exec('real-b3-c', 'b3', 'buy', 0.004, 1990));
    transcript.push(snapshot('buy-mixed', ledger, handled, ['b3'],
      ['real-b3-a', 'real-b3-b', 'real-b3-c']));
  }

  // 4. Sell replace with changed economics: the booked P&L annotations move
  // by the correction's delta.
  {
    const { ledger, handled } = open('sell-replace');
    ledger.startNewCycle();
    ledger.ingestFill(synthetic('synthetic-s4', 's4', 'sell', 0.02, 2000));
    ledger.commitSellBooking('s4', { bodyPnl: 5, bodyCostBasis: 34.96, bodyBtcQty: 0.02,
      bodyHoldbackAsset: 0.001, bodyId: 'sold-body' }, { soldSize: 0.02 });
    ledger.claimCapitalCredit('s4', 0.02);
    step(ledger, exec('real-s4-a', 's4', 'sell', 0.01, 2100));
    step(ledger, exec('real-s4-b', 's4', 'sell', 0.01, 2000, { fee: 0.03, netFee: 0.03 }));
    transcript.push(snapshot('sell-replace', ledger, handled, ['s4'], ['real-s4-a', 'real-s4-b']));
  }

  // 5. Sell preserve over one booked and one unbooked coverage row.
  {
    const { ledger, handled } = open('sell-mixed');
    ledger.startNewCycle();
    ledger.ingestFill(synthetic('synthetic-s5-0.01', 's5', 'sell', 0.01, 2000));
    ledger.ingestFill(synthetic('synthetic-s5-0.02', 's5', 'sell', 0.01, 2000));
    ledger.annotateFillsByOrderIds(['s5'], { bodyPnl: 1, bodyCostBasis: 19, bodyBtcQty: 0.01,
      bodyBooked: true, bodyBookedSize: 0.01 }, { include: f => f.tradeId === 'synthetic-s5-0.01' });
    step(ledger, exec('real-s5', 's5', 'sell', 0.025, 2000));
    transcript.push(snapshot('sell-mixed', ledger, handled, ['s5'], ['real-s5']));
  }

  // 6. Legacy synthetic tradeId shapes (no syntheticCoverage field), then a
  // reload between executions.
  {
    let { ledger, handled } = open('legacy');
    ledger.startNewCycle();
    ledger.ingestFill(exec('synthetic-l6', 'l6', 'buy', 0.01, 2000));
    ledger.ingestFill(exec('synthetic-l7-3', 'l7', 'buy', 0.01, 2000));
    ledger.ingestFill(exec('synthetic-l8-abc', 'l8', 'buy', 0.01, 2000));
    step(ledger, exec('real-l6', 'l6', 'buy', 0.01, 2000));
    ({ ledger, handled } = open('legacy'));
    step(ledger, exec('real-l6', 'l6', 'buy', 0.01, 2000));
    step(ledger, exec('real-l7', 'l7', 'buy', 0.004, 2000));
    ({ ledger, handled } = open('legacy'));
    step(ledger, exec('real-l7-b', 'l7', 'buy', 0.006, 2005));
    step(ledger, exec('real-l8', 'l8', 'buy', 0.01, 2000));
    transcript.push(snapshot('legacy', ledger, handled, ['l6', 'l7', 'l8'],
      ['synthetic-l6', 'real-l6', 'real-l7', 'real-l7-b', 'real-l8']));
  }

  // 7. A failed publication rolls memory, indexes and the dirty flag back so
  // the retry is not mistaken for a durable duplicate.
  {
    const { ledger, handled } = open('rollback');
    ledger.startNewCycle();
    ledger.ingestFill(synthetic('synthetic-r9', 'r9', 'buy', 0.02, 2000));
    const dir = path.dirname(getFillLedgerPath('rollback'));
    let error = null;
    fs.chmodSync(dir, 0o500);
    try {
      ledger.ingestFill(exec('real-r9', 'r9', 'buy', 0.01, 2100), null, { skipPersist: true });
    } catch (err) {
      error = err.code || 'thrown';
    } finally {
      fs.chmodSync(dir, 0o700);
    }
    transcript.push({ rollbackError: error, dirty: ledger.isDirty(),
      ...snapshot('rollback-failed', ledger, handled, ['r9'], ['real-r9']) });
    step(ledger, exec('real-r9', 'r9', 'buy', 0.01, 2100));
    transcript.push(snapshot('rollback-retried', ledger, handled, ['r9'], ['real-r9']));
  }
  return transcript;
};

describe('fill-ledger synthetic coverage (issue #1613)', () => {
  it('ingest results, rows, indexes and journals match the pre-extraction ledger', (t) => {
    if (process.getuid && process.getuid() === 0) {
      t.skip('root ignores the read-only directory used to fail publication');
      return;
    }
    const originalNow = Date.now;
    Date.now = () => NOW;
    try {
      const transcript = runTranscript();
      const digest = crypto.createHash('sha256').update(JSON.stringify(transcript)).digest('hex');
      if (process.env.PRINT_COVERAGE_TRANSCRIPT) {
        process.stdout.write(`${JSON.stringify(transcript, null, 2)}\n${digest}\n`);
      }
      // Spot checks so a digest mismatch has a readable first failure.
      const rollback = transcript.find(entry => entry.name === 'rollback-failed');
      assert.ok(rollback.rollbackError, 'publication failure must throw');
      assert.deepEqual(rollback.processed, [false], 'rolled-back execution is not a duplicate');
      assert.deepEqual(rollback.sizes, [0.02]);
      const retried = transcript.find(entry => entry.name === 'rollback-retried');
      assert.deepEqual(retried.processed, [true]);
      assert.equal(digest, EXPECTED_TRANSCRIPT_DIGEST);
    } finally {
      Date.now = originalNow;
    }
  });

  describe('pure helpers', () => {
    it('recognizes coverage by field and by the legacy synthetic tradeId shapes', () => {
      const row = (tradeId, extra = {}) => ({ tradeId, orderId: 'o', ...extra });
      assert.equal(coverage.isSyntheticCoverage(row('x', { syntheticCoverage: {} })), true);
      assert.equal(coverage.isSyntheticCoverage(row('synthetic-o')), true);
      assert.equal(coverage.isSyntheticCoverage(row('synthetic-o-0.02')), true);
      assert.equal(coverage.isSyntheticCoverage(row('synthetic-o-abc')), false);
      assert.equal(coverage.isSyntheticCoverage(row('real')), false);
    });

    it('measures unresolved coverage net of reconciled trades', () => {
      const row = { tradeId: 't', orderId: 'o', size: 0.02,
        syntheticCoverage: { reconciledTrades: [{ size: 0.005 }, { size: 0.015 }] } };
      assert.equal(coverage.unresolvedSyntheticSize(row), 0);
      assert.equal(coverage.isUnresolvedSyntheticCoverage(row), false);
      row.syntheticCoverage.reconciledTrades.pop();
      assert.equal(coverage.unresolvedSyntheticSize(row), 0.015);
      assert.equal(coverage.isUnresolvedSyntheticCoverage(row), true);
    });

    it('plans without mutating the ledger state it reads', () => {
      /** @type {import('../src/types').Fill} */
      const seed = { tradeId: 'synthetic-o', orderId: 'o', side: 'buy', size: 0.02, price: 2000,
        quoteAmount: 40, fee: 0.04, netFee: 0.04, rebate: 0, timestamp: 1, cycleId: null,
        feeAsset: 'USD', liquidityIndicator: 'MAKER', ingestedAt: 1,
        syntheticCoverage: {} };
      const fills = new Map([[seed.tradeId, seed]]);
      const syntheticOrders = new Set(['o']);
      const before = JSON.stringify([...fills]);
      const reported = Object.freeze({ tradeId: 'real', orderId: 'o', side: 'buy', size: 0.01,
        price: 2000, quoteAmount: 20, fee: 0.02, netFee: 0.02, rebate: 0, timestamp: 2, cycleId: null,
        feeAsset: 'USD', liquidityIndicator: 'MAKER', ingestedAt: 2 });
      const plan = coverage.reconcileSyntheticCoverage(reported, { fills, syntheticOrders });
      assert.equal(plan.mode, 'replace');
      assert.equal(plan.replacements[0].residual.size, 0.01);
      assert.equal(JSON.stringify([...fills]), before);
      assert.equal(coverage.reconcileSyntheticCoverage(reported, { fills, syntheticOrders: new Set() }), null);
      assert.equal(coverage.reconcileSyntheticCoverage(seed, { fills, syntheticOrders }), null,
        'a coverage row never reconciles against coverage');
    });

    it('lists bookable fills per reconciliation mode', () => {
      const fill = { tradeId: 'real', side: 'sell', size: 0.01 };
      assert.deepEqual(coverage.getBookableReconciliationFills(fill, null), [fill]);
      assert.deepEqual(coverage.getBookableReconciliationFills(fill, { mode: 'replace' }), []);
      const booked = { tradeId: 'a', side: 'sell', size: 0.01, bodyBooked: true };
      const unbooked = { tradeId: 'b', side: 'sell', size: 0.01, price: 1 };
      const allocation = (row) => ({ row, size: 0.005, quoteAmount: 10, fee: 0, netFee: 0, rebate: 0 });
      assert.deepEqual(coverage.getBookableReconciliationFills(fill, { mode: 'preserve',
        allocations: [allocation(booked), allocation(unbooked)] }), [
        { ...unbooked, size: 0.005, quoteAmount: 10, fee: 0, netFee: 0, rebate: 0, price: 2000,
          syntheticCoverageAllocation: true },
        fill,
      ]);
    });
  });

  describe('targeted delta rollback and orderIdIndex lookups', () => {
    /**
     * @param {string} tradeId
     * @param {string} orderId
     * @param {'buy' | 'sell'} side
     * @param {number} size
     * @param {number} price
     * @param {Record<string, any>} [extra]
     * @returns {import('../src/types').Fill}
     */
    const makeRow = (tradeId, orderId, side, size, price, extra = {}) => ({
      tradeId,
      orderId,
      side,
      size,
      price,
      quoteAmount: size * price,
      fee: size * 2,
      netFee: size * 2,
      rebate: 0,
      feeAsset: 'USDC',
      liquidityIndicator: 'MAKER',
      timestamp: NOW,
      ingestedAt: NOW,
      cycleId: 'cycle-1',
      ...extra,
    });

    /**
     * @param {import('../src/types').Fill[]} rows
     */
    const buildState = (rows) => {
      /** @type {Map<string, import('../src/types').Fill>} */
      const fills = new Map();
      /** @type {Map<string, Set<string>>} */
      const cycleIndex = new Map();
      /** @type {Map<string, number>} */
      const orderSizeIndex = new Map();
      /** @type {Map<string, Set<string>>} */
      const orderIdIndex = new Map();
      /** @type {Set<string>} */
      const syntheticOrders = new Set();
      /** @type {Set<string>} */
      const reconciledTradeIds = new Set();
      /** @type {Set<string>} */
      const pendingCorrectionIds = new Set();

      for (const row of rows) {
        fills.set(row.tradeId, row);
        if (row.cycleId && row.size > 1e-9) {
          const cycleSet = cycleIndex.get(row.cycleId) || new Set();
          cycleSet.add(row.tradeId);
          cycleIndex.set(row.cycleId, cycleSet);
        }
        const orderSet = orderIdIndex.get(row.orderId) || new Set();
        orderSet.add(row.tradeId);
        orderIdIndex.set(row.orderId, orderSet);
        orderSizeIndex.set(row.orderId, (orderSizeIndex.get(row.orderId) || 0) + row.size);
        if (coverage.isUnresolvedSyntheticCoverage(row)) syntheticOrders.add(row.orderId);
      }

      return {
        fills,
        cycleIndex,
        orderSizeIndex,
        orderIdIndex,
        syntheticOrders,
        reconciledTradeIds,
        pendingCorrectionIds,
      };
    };

    const serializeState = (state) => JSON.stringify({
      fills: Array.from(state.fills.entries()),
      cycleIndex: Array.from(state.cycleIndex.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, Array.from(v)]),
      orderIdIndex: Array.from(state.orderIdIndex.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, Array.from(v)]),
      orderSizeIndex: Array.from(state.orderSizeIndex.entries()).sort(([a], [b]) => a.localeCompare(b)),
      syntheticOrders: Array.from(state.syntheticOrders).sort(),
      reconciledTradeIds: Array.from(state.reconciledTradeIds).sort(),
      pendingCorrectionIds: Array.from(state.pendingCorrectionIds).sort(),
    });

    it('restores mutated fills, cycleIndex, orderIdIndex, and pendingCorrectionIds across buy and sell economic corrections', () => {
      const state = buildState([
        makeRow('hist-1', 'hist-ord', 'buy', 0.01, 1800, { cycleId: 'cycle-1' }),
        // Buy replace order linked to a multi-row sell order
        makeRow('synthetic-br', 'buy-rep', 'buy', 0.02, 2000, {
          cycleId: 'cycle-2',
          syntheticCoverage: { orderId: 'buy-rep' },
          isBodyOwned: true,
          bodyId: 'body-1',
          consumedBy: { 'sell-linked': 0.02 },
          sellOrderId: 'sell-linked',
        }),
        makeRow('sell-linked-a', 'sell-linked', 'sell', 0.01, 2200, {
          cycleId: 'cycle-2',
          bodyPnl: 3.96,
          bodyCostBasis: 40.04,
          bodyBtcQty: 0.02,
          bodyAvgPrice: 2002,
          bodyBooked: true,
        }),
        makeRow('sell-linked-b', 'sell-linked', 'sell', 0.01, 2200, {
          cycleId: 'cycle-2',
          bodyPnl: 3.96,
          bodyCostBasis: 40.04,
          bodyBtcQty: 0.02,
          bodyAvgPrice: 2002,
          bodyBooked: true,
        }),
        // Buy identity-only preserve order (differing cycleId forces preserve mode)
        makeRow('synthetic-bp-1', 'buy-pres', 'buy', 0.01, 2000, {
          cycleId: 'cycle-3',
          syntheticCoverage: { orderId: 'buy-pres' },
        }),
        makeRow('synthetic-bp-2', 'buy-pres', 'buy', 0.01, 2000, {
          cycleId: 'cycle-4',
          syntheticCoverage: { orderId: 'buy-pres' },
        }),
        // Sell replace order with an existing real partial fill on the same orderId
        makeRow('real-sc-0', 'sell-corr', 'sell', 0.01, 2100, {
          cycleId: 'cycle-5',
          bodyPnl: 5,
          satellitePnl: 1,
          bodyBooked: true,
        }),
        makeRow('synthetic-sc-1', 'sell-corr', 'sell', 0.01, 2000, {
          cycleId: 'cycle-5',
          syntheticCoverage: { orderId: 'sell-corr' },
          bodyPnl: 5,
          satellitePnl: 1,
          bodyBooked: true,
        }),
        // Sell identity-only preserve order (one booked, one unbooked forces preserve)
        makeRow('synthetic-sp-1', 'sell-pres', 'sell', 0.01, 2000, {
          cycleId: 'cycle-6',
          syntheticCoverage: { orderId: 'sell-pres' },
          bodyPnl: 2,
          satellitePnl: 0.5,
          bodyBooked: true,
        }),
        makeRow('synthetic-sp-2', 'sell-pres', 'sell', 0.01, 2000, {
          cycleId: 'cycle-6',
          syntheticCoverage: { orderId: 'sell-pres' },
        }),
      ]);
      state.pendingCorrectionIds.add('hist-pending');
      state.pendingCorrectionIds.add('synthetic-sp-1');

      const cov = coverage.createSyntheticCoverage(state);
      const histRef = state.fills.get('hist-1');

      /**
       * @param {import('../src/types').Fill} reported
       * @param {() => void} assertMutated
       */
      const applyAndRollback = (reported, assertMutated) => {
        const before = serializeState(state);
        const reconciliation = cov.reconcile(reported);
        assert.ok(reconciliation, `expected reconciliation for ${reported.tradeId}`);
        const row = reconciliation.ledgerExecution;
        const replacements = reconciliation.replacements || [];
        const rollback = cov.captureIngestRollback(row, reported.tradeId, reconciliation);
        assert.ok(rollback);

        if (reconciliation.mode === 'preserve') {
          cov.recordPreservedCoverage(row, reconciliation, reported.tradeId);
        }
        cov.applyCoverageReplacements(replacements);
        if (row.size > 1e-9) state.fills.set(reported.tradeId, row);
        cov.refreshSyntheticOrder(row, reconciliation);
        cov.indexIngestedFill(row, reported.tradeId, replacements);
        if (row.buyEconomicCorrection) cov.journalBuyEconomicCorrection(row, reconciliation);
        if (row.sellEconomicCorrection) cov.journalSellEconomicCorrection(row, reconciliation);

        assertMutated();

        cov.restoreIngestRollback(rollback, row, reported.tradeId);
        assert.equal(serializeState(state), before, `rollback must restore full state for ${reported.tradeId}`);
        assert.equal(state.fills.get('hist-1'), histRef, 'unrelated fill row must keep reference identity');
      };

      // 1. Buy replace with buy economic correction touching linked sell rows
      applyAndRollback(
        makeRow('real-br', 'buy-rep', 'buy', 0.02, 2100, { cycleId: 'cycle-99' }),
        () => {
          assert.equal(state.fills.has('synthetic-br'), false);
          assert.equal(state.fills.has('real-br'), true);
          assert.equal(state.pendingCorrectionIds.has('real-br'), true);
          assert.notEqual(state.fills.get('sell-linked-a')?.bodyCostBasis, 40.04);
          assert.notEqual(state.fills.get('sell-linked-b')?.bodyCostBasis, 40.04);
        },
      );

      // 2. Buy identity-only preserve journaling onto allocations[0].row
      applyAndRollback(
        makeRow('real-bp', 'buy-pres', 'buy', 0.015, 2050, { cycleId: 'cycle-3' }),
        () => {
          assert.equal(state.fills.has('real-bp'), false);
          assert.equal(state.reconciledTradeIds.has('real-bp'), true);
          assert.equal(state.pendingCorrectionIds.has('synthetic-bp-1'), true);
          const bp1 = /** @type {Record<string, any> | undefined} */ (state.fills.get('synthetic-bp-1'));
          assert.equal(bp1?.buyEconomicCorrections?.length, 1);
        },
      );

      // 3. Sell replace with sell economic correction mutating all rows for orderId
      applyAndRollback(
        makeRow('real-sc-1', 'sell-corr', 'sell', 0.01, 2150, { cycleId: 'cycle-5' }),
        () => {
          assert.equal(state.fills.has('synthetic-sc-1'), false);
          assert.equal(state.fills.has('real-sc-1'), true);
          assert.equal(state.pendingCorrectionIds.has('real-sc-1'), true);
          assert.notEqual(state.fills.get('real-sc-0')?.bodyPnl, 5);
          assert.notEqual(state.fills.get('real-sc-0')?.satellitePnl, 1);
        },
      );

      // 4. Sell identity-only preserve where journalRow already had a pending correction
      applyAndRollback(
        makeRow('real-sp-1', 'sell-pres', 'sell', 0.015, 2100, { cycleId: 'cycle-6' }),
        () => {
          assert.equal(state.fills.has('real-sp-1'), false);
          assert.equal(state.reconciledTradeIds.has('real-sp-1'), true);
          assert.equal(state.pendingCorrectionIds.has('synthetic-sp-1'), true);
          assert.notEqual(state.fills.get('synthetic-sp-1')?.bodyPnl, 2);
        },
      );
      assert.equal(state.pendingCorrectionIds.has('synthetic-sp-1'), true,
        'pre-existing pendingCorrectionIds membership must be preserved on rollback');
      assert.equal(state.pendingCorrectionIds.has('hist-pending'), true);
    });

    it('uses orderIdIndex and O(k) rollback snapshots as unrelated historical fills grow', () => {
      const HISTORY_COUNT = 5000;
      /** @type {import('../src/types').Fill[]} */
      const rows = [];
      for (let i = 0; i < HISTORY_COUNT; i++) {
        rows.push(makeRow(`hist-${i}`, `hist-order-${i}`, i % 2 === 0 ? 'buy' : 'sell', 0.01, 2000, {
          cycleId: `cycle-${i % 500}`,
          timestamp: NOW - (HISTORY_COUNT - i) * 1000,
        }));
      }
      rows.push(makeRow('synthetic-sell-target', 'sell-target', 'sell', 0.02, 2000, {
        cycleId: 'cycle-target',
        syntheticCoverage: { orderId: 'sell-target' },
        bodyPnl: 4,
        bodyBooked: true,
      }));
      rows.push(makeRow('synthetic-buy-target', 'buy-target', 'buy', 0.02, 2000, {
        cycleId: 'cycle-target',
        syntheticCoverage: { orderId: 'buy-target' },
      }));
      rows.push(makeRow('linked-sell-target', 'linked-sell', 'sell', 0.02, 2200, {
        cycleId: 'cycle-target',
        bodyPnl: 3.96,
        bodyCostBasis: 40.04,
        bodyBtcQty: 0.02,
        bodyAvgPrice: 2002,
        bodyBooked: true,
      }));

      const state = buildState(rows);
      const cov = coverage.createSyntheticCoverage(state);
      const sampleUnrelated = state.fills.get('hist-2500');

      let fillsValuesCalls = 0;
      const originalValues = state.fills.values.bind(state.fills);
      state.fills.values = () => {
        fillsValuesCalls += 1;
        return originalValues();
      };

      // 1. Sell replace with sell economic correction: zero fills.values() scans, O(k) snapshot
      const realSell = makeRow('real-sell-target', 'sell-target', 'sell', 0.01, 2100, { cycleId: 'cycle-target' });
      const sellPlan = cov.reconcile(realSell);
      assert.ok(sellPlan);
      const sellRollback = cov.captureIngestRollback(sellPlan.ledgerExecution, realSell.tradeId, sellPlan);
      assert.ok(sellRollback);
      assert.ok(sellRollback.fills.size <= 4, `expected O(k) fill snapshot, got ${sellRollback.fills.size}`);
      assert.ok(sellRollback.cycleIndex.size <= 2, `expected O(k) cycle snapshot, got ${sellRollback.cycleIndex.size}`);
      cov.applyCoverageReplacements(sellPlan.replacements);
      state.fills.set(realSell.tradeId, sellPlan.ledgerExecution);
      cov.refreshSyntheticOrder(sellPlan.ledgerExecution, sellPlan);
      cov.indexIngestedFill(sellPlan.ledgerExecution, realSell.tradeId, sellPlan.replacements);
      cov.journalSellEconomicCorrection(sellPlan.ledgerExecution, sellPlan);
      cov.restoreIngestRollback(sellRollback, sellPlan.ledgerExecution, realSell.tradeId);

      // 2. Buy replace (matching economics) + direct journalBuyEconomicCorrection: zero fills.values() scans
      const realBuy = makeRow('real-buy-target', 'buy-target', 'buy', 0.02, 2000, { cycleId: 'cycle-target' });
      const buyPlan = cov.reconcile(realBuy);
      assert.ok(buyPlan);
      const buyWithCorrection = {
        ...buyPlan.ledgerExecution,
        buyEconomicCorrection: {
          id: realBuy.tradeId,
          orderId: realBuy.orderId,
          size: 0.02,
          costDelta: 2,
          consumedQty: 0.02,
          owned: true,
          sells: [{ sellOrderId: 'linked-sell', costDelta: 2, capitalCreditFraction: 0 }],
          status: 'pending',
        },
      };
      const buyRollback = cov.captureIngestRollback(buyWithCorrection, realBuy.tradeId, buyPlan);
      assert.ok(buyRollback);
      assert.ok(buyRollback.fills.size <= 4, `expected O(k) buy fill snapshot, got ${buyRollback.fills.size}`);
      assert.ok(buyRollback.cycleIndex.size <= 2, `expected O(k) buy cycle snapshot, got ${buyRollback.cycleIndex.size}`);
      cov.applyCoverageReplacements(buyPlan.replacements);
      state.fills.set(realBuy.tradeId, buyWithCorrection);
      cov.refreshSyntheticOrder(buyWithCorrection, buyPlan);
      cov.indexIngestedFill(buyWithCorrection, realBuy.tradeId, buyPlan.replacements);
      cov.journalBuyEconomicCorrection(buyWithCorrection, buyPlan);
      cov.restoreIngestRollback(buyRollback, buyWithCorrection, realBuy.tradeId);

      assert.equal(fillsValuesCalls, 0, 'indexed reconciliation helpers must not scan fills.values()');
      assert.equal(state.fills.size, HISTORY_COUNT + 3);
      assert.equal(state.fills.get('hist-2500'), sampleUnrelated, 'unrelated rows must remain untouched');
    });

    it('preserves canonical Map insertion order and index consistency on actual EACCES rollback for equal and out-of-order timestamps', (t) => {
      if (process.getuid && process.getuid() === 0) {
        t.skip('root ignores the read-only directory used to fail atomic publication');
        return;
      }
      const { createFillLedger, getFillLedgerPath } = require('../src/ledger/fill-ledger');
      const originalNow = Date.now;
      Date.now = () => NOW;
      try {
        // 1. Equal timestamps (and equal ingestedAt):
        // Canonical order [first, synthetic-s, other], orderIdIndex(target) [first, synthetic-s].
        {
          const ledger = createFillLedger('rollback-order-equal');
          ledger.startNewCycle();
          ledger.ingestFill(exec('first', 'target', 'buy', 0.01, 2000));
          ledger.ingestFill(synthetic('synthetic-s', 'target', 'buy', 0.01, 2000));
          ledger.ingestFill(exec('other', 'other-ord', 'buy', 0.01, 2000));

          const ledgerPath = getFillLedgerPath('rollback-order-equal');
          const dir = path.dirname(ledgerPath);
          const beforeCanonicalIds = ledger.getAllFills().map(f => f.tradeId);
          const beforeOrderIds = ledger.getFillsForOrder('target').map(f => f.tradeId);
          const beforeCycleIds = ledger.getCurrentCycleFills().map(f => f.tradeId);
          const beforeFills = structuredClone(ledger.getAllFills());
          const beforeDisk = fs.readFileSync(ledgerPath, 'utf8');

          assert.deepEqual(beforeCanonicalIds, ['first', 'synthetic-s', 'other']);
          assert.deepEqual(beforeOrderIds, ['first', 'synthetic-s']);

          let errCode = null;
          fs.chmodSync(dir, 0o500);
          try {
            ledger.ingestFill(exec('real-s', 'target', 'buy', 0.01, 2100));
          } catch (err) {
            errCode = err.code || 'thrown';
          } finally {
            fs.chmodSync(dir, 0o700);
          }

          assert.equal(errCode, 'EACCES', 'read-only directory must fail atomic publication with EACCES');
          assert.deepEqual(ledger.getAllFills().map(f => f.tradeId), ['first', 'synthetic-s', 'other'],
            'equal-timestamp deletion rollback must preserve canonical Map insertion order');
          assert.deepEqual(ledger.getFillsForOrder('target').map(f => f.tradeId), ['first', 'synthetic-s'],
            'orderIdIndex must stay consistent with canonical order after rollback');
          assert.deepEqual(ledger.getCurrentCycleFills().map(f => f.tradeId), beforeCycleIds);
          assert.deepEqual(ledger.getAllFills(), beforeFills);
          assert.equal(ledger.hasProcessedTrade('real-s'), false);
          assert.equal(ledger.isDirty(), false);
          assert.equal(fs.readFileSync(ledgerPath, 'utf8'), beforeDisk);

          // Retry succeeds once writable again.
          const retried = ledger.ingestFill(exec('real-s', 'target', 'buy', 0.01, 2100));
          assert.equal(retried.ingested, true);
          assert.deepEqual(ledger.getAllFills().map(f => f.tradeId), ['first', 'other', 'real-s']);
          assert.deepEqual(ledger.getFillsForOrder('target').map(f => f.tradeId), ['first', 'real-s']);
        }

        // 2. Out-of-order timestamps (historical arrival ingested after newer fills):
        // Canonical order [recent, synthetic-mid, historical-other] is reverse-chronological;
        // rollback must NOT re-sort by timestamp.
        {
          const ledger = createFillLedger('rollback-order-historical');
          ledger.startNewCycle();
          ledger.ingestFill(exec('recent', 'target', 'buy', 0.01, 2000, { tradeTime: '2026-10-17T02:00:00.000Z' }));
          ledger.ingestFill(synthetic('synthetic-mid', 'target', 'buy', 0.01, 2000, { tradeTime: '2026-10-17T01:00:00.000Z' }));
          ledger.ingestFill(exec('historical-other', 'other-ord', 'buy', 0.01, 2000, { tradeTime: '2026-10-17T00:00:00.000Z' }));

          const ledgerPath = getFillLedgerPath('rollback-order-historical');
          const dir = path.dirname(ledgerPath);
          const beforeCanonicalIds = ledger.getAllFills().map(f => f.tradeId);
          const beforeOrderIds = ledger.getFillsForOrder('target').map(f => f.tradeId);
          const beforeCycleIds = ledger.getCurrentCycleFills().map(f => f.tradeId);
          const beforeFills = structuredClone(ledger.getAllFills());
          const beforeDisk = fs.readFileSync(ledgerPath, 'utf8');

          assert.deepEqual(beforeCanonicalIds, ['recent', 'synthetic-mid', 'historical-other']);
          assert.deepEqual(beforeOrderIds, ['synthetic-mid', 'recent']);

          let errCode = null;
          fs.chmodSync(dir, 0o500);
          try {
            ledger.ingestFill(exec('real-mid', 'target', 'buy', 0.01, 2100, { tradeTime: '2026-10-17T01:00:00.000Z' }));
          } catch (err) {
            errCode = err.code || 'thrown';
          } finally {
            fs.chmodSync(dir, 0o700);
          }

          assert.equal(errCode, 'EACCES', 'read-only directory must fail atomic publication with EACCES');
          assert.deepEqual(ledger.getAllFills().map(f => f.tradeId), ['recent', 'synthetic-mid', 'historical-other'],
            'out-of-order deletion rollback must preserve original canonical Map insertion order');
          assert.deepEqual(ledger.getFillsForOrder('target').map(f => f.tradeId), ['synthetic-mid', 'recent'],
            'orderIdIndex must stay consistent after out-of-order rollback');
          assert.deepEqual(ledger.getCurrentCycleFills().map(f => f.tradeId), beforeCycleIds);
          assert.deepEqual(ledger.getAllFills(), beforeFills);
          assert.equal(ledger.hasProcessedTrade('real-mid'), false);
          assert.equal(ledger.isDirty(), false);
          assert.equal(fs.readFileSync(ledgerPath, 'utf8'), beforeDisk);

          // Retry succeeds once writable again.
          const retried = ledger.ingestFill(exec('real-mid', 'target', 'buy', 0.01, 2100, { tradeTime: '2026-10-17T01:00:00.000Z' }));
          assert.equal(retried.ingested, true);
          assert.deepEqual(ledger.getAllFills().map(f => f.tradeId), ['recent', 'historical-other', 'real-mid']);
          assert.deepEqual(ledger.getFillsForOrder('target').map(f => f.tradeId), ['real-mid', 'recent']);
        }
      } finally {
        Date.now = originalNow;
      }
    });
  });
});
