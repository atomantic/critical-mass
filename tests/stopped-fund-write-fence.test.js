// @ts-check
/**
 * Operator writes to a stopped fund's files (issue #3057): one write per fund,
 * and none while an engine start or stop or an interrupted DCA import owns the
 * files. The stopped fund's market-data service writes nothing (issue #3060).
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { createStoppedFundWriteFence } = require('../src/engine/stopped-fund-write-fence');
const { createMarketDataService } = require('../src/engine/market-data-service');
const { fundKey, fundLabel } = require('../src/shared-utils');
const { drainPendingWrites } = require('../src/storage/pending-writes');
const { deferred } = require('./helpers/deferred');

const EXCHANGE = 'coinbase';
const PAIR = 'BTC-USDC';

const createFence = (overrides = {}) => createStoppedFundWriteFence({
  regimeEngines: new Map(), fundKey, fundLabel,
  invalidateStandaloneLedger: () => {},
  isStartInFlight: () => false, isStopInFlight: () => false,
  isDcaImportPending: () => false,
  ...overrides,
});

describe('stopped-fund ledger write fence (issue #3057)', () => {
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

  it('drops the cached standalone ledger before and after a stopped-fund write', async () => {
    const events = [];
    const fence = createFence({ invalidateStandaloneLedger: () => events.push('invalidate') });
    await fence.run(EXCHANGE, PAIR, 'recalculate', () => events.push('write'));
    assert.deepEqual(events, ['invalidate', 'write', 'invalidate']);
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
    const untouched = () => assert.fail('must not write');
    const running = createFence({ regimeEngines });
    assert.equal(await running.run(EXCHANGE, PAIR, 'recalculate', () => 'direct'), 'direct');

    for (const fence of [
      createFence({ regimeEngines, isStopInFlight: () => true }),
      createFence({ isStartInFlight: () => true }),
      createFence({ isDcaImportPending: () => true }),
    ]) {
      const result = await fence.run(EXCHANGE, PAIR, 'recalculate', untouched);
      assert.equal(result.success, false);
      assert.equal(result.retryable, true);
    }
  });

  it('a stopped fund\'s market-data service has no ledger to write', () => {
    const service = createMarketDataService(EXCHANGE, PAIR);
    for (const name of ['injectFillLedger', 'handleOrderUpdate']) {
      assert.equal(name in service._test, false, `${name} is gone`);
    }
    assert.equal('whenIdle' in service, false, 'no order work to join');
  });
});
