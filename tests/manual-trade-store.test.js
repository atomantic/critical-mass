/**
 * Manual-trade store write failures. Every mutator that ends in persist() must
 * leave the in-memory store exactly as it was when the write fails, so the
 * cached store never diverges from manual-trades.json and a retry is not
 * short-circuited by a change that never reached disk.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createManualTradeStore, STATUS } = require('../src/ledger/manual-trade-store');
const { resolveFundDataDir } = require('../src/config/fund-paths');

const PAIR = 'BTC-USDC';
const BUY = { buyOrderId: 'buy-1', buyPrice: 99, buySize: 1, buyQuoteAmount: 99, buyTimestamp: 2_000, buyFillTradeIds: ['buy-fill-1'] };
const SELL = { sellOrderId: 'sell-1', sellPrice: 100, sellSize: 1, sellQuoteAmount: 100, sellTimestamp: 1_000, sellFillTradeIds: ['sell-fill-1'] };
const PAIR_BUY = { ...BUY, buyOrderId: 'buy-2' };
const PAIR_SELL = { ...SELL, sellOrderId: 'sell-2' };
const SETTLE = { outcome: 'filled', exchangeStatus: 'FILLED', filledSize: 1, filledQuote: 99, fillTradeIds: ['buy-fill-1'], completesRecovery: true, message: 'filled' };

/** A sell-first trade whose recovery buy `orderId` is live. */
const placedRecoverySell = (store, orderId) => {
  const trade = store.addManualSell(SELL);
  store.recordRecoveryBuy(trade.id, orderId, 99, 1);
  return trade.id;
};

/**
 * Each row sets up a store (setup), then runs one mutation (act) that the
 * test makes fail once. `act` runs again on retry and must then persist.
 */
const MUTATORS = [
  {
    name: 'addManualSell refreshes a recorded sell (refreshSellTotals)',
    setup: (store) => ({ id: store.addManualSell(SELL).id }),
    act: (store) => store.addManualSell({ ...SELL, sellSize: 2, sellQuoteAmount: 200, sellFillTradeIds: ['sell-fill-1', 'sell-fill-2'] }),
  },
  {
    name: 'addManualSell inserts a new sell (insertTradeRecord)',
    setup: () => ({}),
    act: (store) => store.addManualSell(SELL),
  },
  {
    name: 'addManualBuy inserts a new buy (insertTradeRecord)',
    setup: () => ({}),
    act: (store) => store.addManualBuy(BUY),
  },
  {
    name: 'addPairedTrade inserts a new pair (insertTradeRecord)',
    setup: () => ({}),
    act: (store) => store.addPairedTrade(PAIR_BUY, PAIR_SELL, 'paired'),
  },
  {
    name: 'addPairedTrade promotes a matching recovery in place',
    setup: (store) => ({ id: placedRecoverySell(store, BUY.buyOrderId) }),
    act: (store) => store.addPairedTrade(BUY, SELL, 'promoted'),
  },
  {
    name: 'refreshBuyTotals',
    setup: (store) => ({ id: store.addManualBuy(BUY).id }),
    act: (store, { id }) => store.refreshBuyTotals(id, { buyPrice: 98, buySize: 2, buyQuoteAmount: 196, buyFillTradeIds: ['buy-fill-1', 'buy-fill-2'] }),
  },
  {
    name: 'markTpPlaced',
    setup: (store) => ({ id: store.addManualBuy(BUY).id }),
    act: (store, { id }) => store.markTpPlaced(id, 'body-1'),
  },
  {
    name: 'releaseRecoveryIntent',
    setup: (store) => {
      const trade = store.addManualSell(SELL);
      store.recordRecoveryIntent(trade.id, { productId: PAIR, size: 1, price: 99 });
      return { id: trade.id };
    },
    act: (store, { id }) => store.releaseRecoveryIntent(id, 'released'),
  },
  {
    name: 'recordRecoveryBuy',
    setup: (store) => ({ id: store.addManualSell(SELL).id }),
    act: (store, { id }) => store.recordRecoveryBuy(id, 'recovery-1', 99, 1),
  },
  {
    name: 'linkExistingBuy',
    setup: (store) => ({ id: store.addManualSell(SELL).id }),
    act: (store, { id }) => store.linkExistingBuy(id, 'recovery-2'),
  },
  {
    name: 'settleRecoveryAttempt',
    setup: (store) => ({ id: placedRecoverySell(store, 'recovery-1') }),
    act: (store, { id }) => store.settleRecoveryAttempt(id, SETTLE),
  },
  {
    name: 'recordCheck',
    setup: (store) => ({ id: store.addManualSell(SELL).id }),
    act: (store, { id }) => store.recordCheck(id, { message: 'checked' }),
  },
  {
    name: 'dismissFills adds only the IDs this call adds',
    setup: (store) => {
      store.dismissFills(['dismissed-0']);
      return {};
    },
    act: (store) => store.dismissFills(['dismissed-0', 'dismissed-1']),
    verifyDisk: (disk) => assert.deepEqual(disk.dismissedFillOrderIds, ['dismissed-0', 'dismissed-1']),
  },
];

const byId = (rows) => Object.fromEntries(rows.map((row) => [row.id, row]));

/** Everything the store holds in memory, as plain data. */
const snapshot = (store) => ({
  trades: store.getAll(),
  dismissed: store.getDismissedOrderIds(),
  external: store.getExternalOrders(),
});

describe('manual trade store rolls back in-memory state when persist() fails', () => {
  for (const [index, mutator] of MUTATORS.entries()) {
    it(mutator.name, (t) => {
      const exchange = `manual-store-rollback-${index}`;
      t.after(() => fs.rmSync(resolveFundDataDir(exchange, PAIR), { recursive: true, force: true }));
      const store = createManualTradeStore(exchange, PAIR);
      const file = path.join(resolveFundDataDir(exchange, PAIR), 'manual-trades.json');
      const realRenameSync = fs.renameSync;
      let failNextWrite = false;
      t.mock.method(fs, 'renameSync', (from, to, ...rest) => {
        if (failNextWrite && String(to) === file) {
          failNextWrite = false;
          throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
        }
        return realRenameSync(from, to, ...rest);
      });

      store.persist();
      const ctx = mutator.setup(store);
      const tracked = ctx.id ? store.getById(ctx.id) : null;
      const diskBefore = fs.readFileSync(file, 'utf8');
      const memoryBefore = structuredClone(snapshot(store));

      failNextWrite = true;
      assert.throws(() => mutator.act(store, ctx), /ENOSPC/);

      assert.deepStrictEqual(snapshot(store), memoryBefore);
      if (tracked) assert.equal(store.getById(ctx.id), tracked, 'trade object identity kept');
      assert.equal(fs.readFileSync(file, 'utf8'), diskBefore, 'failed write left the file untouched');

      mutator.act(store, ctx);
      assert.notDeepEqual(snapshot(store), memoryBefore, 'retry applied the change');

      const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.deepStrictEqual(
        byId(disk.trades),
        byId(JSON.parse(JSON.stringify(store.getAll()))),
        'manual-trades.json matches memory after the retry',
      );
      if (mutator.verifyDisk) mutator.verifyDisk(disk);
    });
  }
});

describe('manual trade store refreshes a grown sell (#3673)', () => {
  it('keeps a completed trade completed when its recovered size already covers the sell', (t) => {
    const exchange = 'manual-store-grown-sell-covered';
    t.after(() => fs.rmSync(resolveFundDataDir(exchange, PAIR), { recursive: true, force: true }));
    const store = createManualTradeStore(exchange, PAIR);
    const id = placedRecoverySell(store, 'recovery-1');
    // A record settled before the cap: more recovered than was sold.
    const { buyFilledAt } = store.settleRecoveryAttempt(id, { ...SETTLE, filledSize: 3, filledQuote: 297 });

    store.addManualSell({ ...SELL, sellSize: 2, sellQuoteAmount: 200, sellFillTradeIds: ['sell-fill-1', 'sell-fill-2'] });

    const trade = store.getById(id);
    assert.equal(trade.status, STATUS.COMPLETED);
    assert.equal(trade.buyFilledAt, buyFilledAt);
    assert.equal(trade.sellSize, 2);
    assert.equal(trade.sellQuoteAmount, 200);
    assert.deepEqual(trade.sellFillTradeIds, ['sell-fill-1', 'sell-fill-2']);
  });
});
