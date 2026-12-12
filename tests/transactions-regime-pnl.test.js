// @ts-check
// Regression test for issue #204: TransactionsRegime's Total P&L / Holdback
// summary multiplied per-order P&L annotations by the number of partial
// fills. The engine (src/ledger/fill-ledger.js annotateFillsByOrderId)
// writes bodyPnl/satellitePnl/bodyHoldbackAsset identically to EVERY
// partial-fill row of the same orderId, so summing across rows inflates
// Total P&L and Holdback by Nx for any TP that filled in N partials.
//
// shared/transactions-regime-pnl.mjs is the extracted pure
// aggregation function (used by the server and the admin) that dedupes
// these annotations once per orderId and prorates them across partial rows,
// so per-row display shows a fair share and the sum across rows reproduces
// exactly the single annotated total.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const modulePath = pathToFileURL(
  path.join(__dirname, '..', 'shared', 'transactions-regime-pnl.mjs')
).href;

describe('transactionsRegimePnl.computeFillsWithPnL', () => {
  it('sums a 3-partial annotated sell to the single bodyPnl/bodyHoldbackAsset value, not 3x it', async () => {
    const { computeFillsWithPnL } = await import(modulePath);

    // One TP order ('tp-1') filled in 3 partials. The engine annotates the
    // SAME bodyPnl (30) and bodyHoldbackAsset (0.05) on every partial row —
    // this is the real-world shape that triggered the bug.
    const fills = [
      {
        orderId: 'tp-1', side: 'sell', bodyId: 'body-1', isBodyOwned: true,
        size: 0.3, price: 120, quoteAmount: 36, netFee: 0,
        bodyPnl: 30, bodyHoldbackAsset: 0.05,
        timestamp: 1000,
      },
      {
        orderId: 'tp-1', side: 'sell', bodyId: 'body-1', isBodyOwned: true,
        size: 0.3, price: 120, quoteAmount: 36, netFee: 0,
        bodyPnl: 30, bodyHoldbackAsset: 0.05,
        timestamp: 1001,
      },
      {
        orderId: 'tp-1', side: 'sell', bodyId: 'body-1', isBodyOwned: true,
        size: 0.3, price: 120, quoteAmount: 36, netFee: 0,
        bodyPnl: 30, bodyHoldbackAsset: 0.05,
        timestamp: 1002,
      },
    ];

    const enriched = computeFillsWithPnL(fills);
    assert.equal(enriched.length, 3);

    const totalPnl = enriched.reduce((sum, f) => sum + (f.pnl ?? 0), 0);
    const totalHoldback = enriched.reduce((sum, f) => sum + (f.holdbackAsset ?? 0), 0);

    // Must equal the single annotated value — NOT 3x it (90 / 0.15), which is
    // what the pre-fix per-row summation produced.
    assert.ok(Math.abs(totalPnl - 30) < 1e-9, `expected totalPnl ~30, got ${totalPnl}`);
    assert.ok(Math.abs(totalHoldback - 0.05) < 1e-9, `expected totalHoldback ~0.05, got ${totalHoldback}`);

    // Per-row display must show a prorated share (equal thirds here since all
    // three partials are the same size), not the full order value repeated.
    for (const f of enriched) {
      assert.ok(Math.abs(f.pnl - 10) < 1e-9, `expected each row's prorated pnl ~10, got ${f.pnl}`);
      assert.ok(Math.abs(f.holdbackAsset - 0.05 / 3) < 1e-9, `expected each row's prorated holdback ~${0.05 / 3}, got ${f.holdbackAsset}`);
    }
  });

  it('prorates unevenly-sized partial fills proportionally to their share of order value', async () => {
    const { computeFillsWithPnL } = await import(modulePath);

    const fills = [
      {
        orderId: 'tp-2', side: 'sell', bodyId: 'body-2', isBodyOwned: true,
        size: 0.7, price: 100, quoteAmount: 70, netFee: 0,
        bodyPnl: 20, bodyHoldbackAsset: 0.1,
        timestamp: 2000,
      },
      {
        orderId: 'tp-2', side: 'sell', bodyId: 'body-2', isBodyOwned: true,
        size: 0.3, price: 100, quoteAmount: 30, netFee: 0,
        bodyPnl: 20, bodyHoldbackAsset: 0.1,
        timestamp: 2001,
      },
    ];

    const enriched = computeFillsWithPnL(fills);
    const totalPnl = enriched.reduce((sum, f) => sum + (f.pnl ?? 0), 0);
    const totalHoldback = enriched.reduce((sum, f) => sum + (f.holdbackAsset ?? 0), 0);

    assert.ok(Math.abs(totalPnl - 20) < 1e-9, `expected totalPnl ~20, got ${totalPnl}`);
    assert.ok(Math.abs(totalHoldback - 0.1) < 1e-9, `expected totalHoldback ~0.1, got ${totalHoldback}`);

    // 70/30 split of the order's quote value → 70% / 30% of the annotated pnl
    const [first, second] = enriched;
    assert.ok(Math.abs(first.pnl - 14) < 1e-9, `expected first row pnl ~14, got ${first.pnl}`);
    assert.ok(Math.abs(second.pnl - 6) < 1e-9, `expected second row pnl ~6, got ${second.pnl}`);
  });

  it('leaves an unannotated single-fill sell using the buy-linkage fallback unaffected', async () => {
    const { computeFillsWithPnL } = await import(modulePath);

    const fills = [
      { orderId: 'buy-1', side: 'buy', sellOrderId: 'tp-3', size: 1, price: 50, quoteAmount: 50, netFee: 0, timestamp: 3000 },
      { orderId: 'tp-3', side: 'sell', size: 1, price: 60, quoteAmount: 60, netFee: 0, timestamp: 3001 },
    ];

    const enriched = computeFillsWithPnL(fills);
    const sell = enriched.find(f => f.side === 'sell');
    // proceeds (60) - buy cost (50) = 10
    assert.ok(Math.abs(sell.pnl - 10) < 1e-9, `expected linked-buy pnl ~10, got ${sell.pnl}`);
  });

  it('nets a stale-TP reserves drawdown into the holdback, once per order (#770)', async () => {
    const { computeFillsWithPnL } = await import(modulePath);
    const row = (extra) => ({
      orderId: 'tp-over', side: 'sell', bodyId: 'body-1', isBodyOwned: true,
      size: 0.5, price: 120, quoteAmount: 60, netFee: 0,
      bodyPnl: 10, bodyHoldbackAsset: 0, bodyReservesSoldAsset: 0.02, ...extra,
    });
    const fills = [
      { orderId: 'tp-ok', side: 'sell', bodyId: 'body-0', isBodyOwned: true, size: 1, price: 120, quoteAmount: 120, netFee: 0, bodyPnl: 5, bodyHoldbackAsset: 0.05, timestamp: 900 },
      row({ timestamp: 1000 }),
      row({ timestamp: 1001 }),
    ];
    const enriched = computeFillsWithPnL(fills);
    const total = enriched.reduce((sum, f) => sum + (f.holdbackAsset ?? 0), 0);
    assert.ok(Math.abs(total - 0.03) < 1e-12, `0.05 booked − 0.02 drawn down, got ${total}`);
    for (const f of enriched.filter(x => x.orderId === 'tp-over')) {
      assert.ok(Math.abs(f.holdbackAsset - (-0.01)) < 1e-12, `each partial shows its share of the drawdown, got ${f.holdbackAsset}`);
    }
  });

  it('uses netFee (not the gross fee) when a rebate zeroes the fee, matching the Position card (#1137)', async () => {
    const { computeFillsWithPnL } = await import(modulePath);

    // Coinbase reports a rebate as netFee 0 with a positive gross fee. The
    // cycle-pairing rule (netFee ?? fee) charges nothing; the gross fee must
    // not be deducted from proceeds.
    const fills = [
      { orderId: 'buy-r', side: 'buy', sellOrderId: 'sell-r', size: 1, price: 100, quoteAmount: 100, netFee: 0, fee: 0, timestamp: 4000 },
      { orderId: 'sell-r', side: 'sell', size: 1, price: 120, quoteAmount: 120, netFee: 0, fee: 0.5, timestamp: 4001 },
    ];

    const enriched = computeFillsWithPnL(fills);
    const sell = enriched.find(f => f.side === 'sell');
    // proceeds (120, rebated fee) - linked buy cost (100) = 20
    assert.ok(Math.abs(sell.pnl - 20) < 1e-9, `expected rebated pnl ~20, got ${sell.pnl}`);
  });
});


describe('transactionsRegimePnl untracked / uncovered sells (#2518)', () => {
  it('gives untrackedSell sells null pnl and excludes them from totalPnL', async () => {
    const { computeFillsWithPnL } = await import(modulePath);
    const { summarizeFills } = await import(pathToFileURL(
      path.join(__dirname, '..', 'shared', 'transactions-regime-page.mjs')).href);
    const fills = [
      { orderId: 'b1', side: 'buy', isBodyOwned: true, bodyId: 'body-1', size: 1, price: 100, quoteAmount: 100, netFee: 0, timestamp: 1 },
      { orderId: 'manual-1', side: 'sell', untrackedSell: true, size: 1, price: 50000, quoteAmount: 50000, netFee: 0, timestamp: 2 },
    ];
    const rows = computeFillsWithPnL(fills);
    assert.equal(rows.find(r => r.orderId === 'manual-1').pnl, null);
    assert.equal(summarizeFills(rows).totalPnL, 0);
  });

  it('never assumes $0 cost basis for an uncovered non-body sell', async () => {
    const { computeFillsWithPnL } = await import(modulePath);
    const rows = computeFillsWithPnL([
      { orderId: 's1', side: 'sell', size: 1, price: 50000, quoteAmount: 50000, netFee: 0, timestamp: 1 },
    ]);
    assert.equal(rows[0].pnl, null);
  });

  it('keeps no-orderId sells distinct by tradeId', async () => {
    const { computeFillsWithPnL } = await import(modulePath);
    const rows = computeFillsWithPnL([
      { tradeId: 't1', side: 'sell', isBodyOwned: true, bodyId: 'b', size: 1, price: 110, quoteAmount: 110, netFee: 0, bodyPnl: 10, timestamp: 1 },
      { tradeId: 't2', side: 'sell', isBodyOwned: true, bodyId: 'b', size: 1, price: 120, quoteAmount: 120, netFee: 0, bodyPnl: 20, timestamp: 2 },
    ]);
    assert.deepEqual(rows.map(r => r.pnl), [10, 20]);
  });
});
