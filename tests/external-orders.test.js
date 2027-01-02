// @ts-check
/**
 * External-order records on the manual-trade store. These name exchange
 * orders the operator has identified as outside the fund so the drift sweep
 * stops treating their unrecorded fills as this fund's.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createManualTradeStore } = require('../src/ledger/manual-trade-store');
const { resolveFundDataDir } = require('../src/config/fund-paths');

const EXCHANGE = 'external-order-test';

describe('manual trade external orders', () => {
  it('persists an outside order and reloads it', () => {
    const pair = 'BTC-USDC';
    const store = createManualTradeStore(EXCHANGE, pair);
    const recorded = store.recordExternalOrders([{
      orderId: 'order-outside',
      note: 'manual buy on the shared account',
      clientOrderId: 'client-1',
      exchangeSize: 1,
      ledgerSize: 0.11166857,
      recordedAt: 1_778_849_269_849,
    }]);

    assert.equal(recorded.length, 1);
    assert.equal(store.isExternalOrder('order-outside'), true);
    assert.equal(store.isExternalOrder('other'), false);

    const filePath = path.join(resolveFundDataDir(EXCHANGE, pair), 'manual-trades.json');
    const onDisk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    assert.equal(onDisk.externalOrders.length, 1);
    assert.equal(onDisk.externalOrders[0].clientOrderId, 'client-1');
    assert.deepEqual(onDisk.dismissedFillOrderIds, []);

    const reloaded = createManualTradeStore(EXCHANGE, pair);
    reloaded.load();
    assert.equal(reloaded.isExternalOrder('order-outside'), true);
    const [row] = reloaded.getExternalOrders();
    assert.equal(row.note, 'manual buy on the shared account');
    assert.equal(row.exchangeSize, 1);
    assert.equal(row.ledgerSize, 0.11166857);

    reloaded.recordExternalOrders([{ orderId: 'order-outside', note: 'updated' }]);
    const [updated] = reloaded.getExternalOrders();
    assert.equal(updated.note, 'updated');
    assert.equal(updated.clientOrderId, 'client-1');
    assert.equal(updated.recordedAt, 1_778_849_269_849);
  });

  it('rejects a blank order id without mutating earlier rows in the batch and ignores an empty record', () => {
    const store = createManualTradeStore(EXCHANGE, 'ETH-USDC');
    assert.deepEqual(store.recordExternalOrders([]), []);
    assert.throws(() => store.recordExternalOrders([{ note: 'no id' }]), /orderId/);
    assert.throws(() => store.recordExternalOrders([{ orderId: '   ', note: 'blank' }]), /orderId/);
    assert.throws(
      () => store.recordExternalOrders([{ orderId: 'good-first', note: 'ok' }, { note: 'bad-second' }]),
      /orderId/,
    );
    assert.equal(store.isExternalOrder('good-first'), false);
    assert.deepEqual(store.getExternalOrders(), []);
  });

  it('rolls back in-memory external orders when persist fails', (t) => {
    const store = createManualTradeStore(EXCHANGE, 'SOL-USDC');
    store.recordExternalOrders([{ orderId: 'kept', note: 'original' }]);
    const realRename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (src, dest) => {
      if (String(dest).includes('manual-trades.json')) throw new Error('ENOSPC');
      return realRename(src, dest);
    });

    assert.throws(
      () => store.recordExternalOrders([{ orderId: 'kept', note: 'mutated' }, { orderId: 'new-order', note: 'unwritten' }]),
      /ENOSPC/,
    );
    assert.equal(store.isExternalOrder('new-order'), false);
    assert.equal(store.getExternalOrders().length, 1);
    assert.equal(store.getExternalOrders()[0].note, 'original');
  });
});
