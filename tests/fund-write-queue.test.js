// @ts-check
/**
 * The fund write lock (src/fund-write-queue.js) tested directly with trivial
 * `run` functions, and the proof that the Simple DCA engine re-exports the very
 * same references so there is exactly one lock (issues #1035, #1814, #2100).
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const queue = require('../src/fund-write-queue');
const { getPendingWrites } = require('../src/pending-writes');
const { fundKey } = require('../src/shared-utils');
const { deferred } = require('./helpers/deferred');

const { runFundWrite, DcaBusyError, isDcaBusy, MAX_FUND_OPERATIONS, MAX_GATEWAY_OPERATIONS, _test } = queue;
const EXCHANGE = 'cryptocom';
const PAIR = 'CRO_USD';
const tick = () => new Promise((resolve) => setImmediate(resolve));

describe('fund-write-queue', () => {
  const held = [];
  /**
   * Admit one operation that stays in flight until released.
   * @param {string} exchange
   * @param {string} pair
   */
  const hold = (exchange, pair) => {
    const gate = deferred();
    const done = runFundWrite('test-hold', exchange, pair, () => gate.promise);
    held.push({ gate, done });
    return done;
  };
  const releaseAll = async () => {
    for (const { gate } of held) gate.resolve({});
    await Promise.all(held.map(({ done }) => done.catch(() => {})));
    held.length = 0;
  };

  beforeEach(() => _test.resetOperationCounts());
  afterEach(async () => {
    await releaseAll();
    _test.resetOperationCounts();
  });

  it('is the same lock the Simple DCA engine exports', () => {
    const engine = require('../src/dca-engine');
    for (const name of ['runFundWrite', 'DcaBusyError', 'isDcaBusy', 'MAX_FUND_OPERATIONS', 'MAX_GATEWAY_OPERATIONS', '_test']) {
      assert.equal(engine[name], queue[name], name);
    }
    assert.deepEqual(
      Object.keys(queue).sort(),
      ['DcaBusyError', 'MAX_FUND_OPERATIONS', 'MAX_GATEWAY_OPERATIONS', '_test', 'isDcaBusy', 'resolveFundPairOrUndefined', 'runFundWrite']
    );
    assert.equal(MAX_FUND_OPERATIONS, 8);
    assert.equal(MAX_GATEWAY_OPERATIONS, 32);
  });

  it('rejects the 9th operation on one fund at once without running it or registering a pending write', async () => {
    for (let i = 0; i < MAX_FUND_OPERATIONS; i++) hold(EXCHANGE, PAIR);
    await tick();
    const pendingBefore = getPendingWrites().length;
    assert.equal(pendingBefore, MAX_FUND_OPERATIONS);

    let ran = false;
    const refused = await runFundWrite('test-excess', EXCHANGE, PAIR, async () => { ran = true; return {}; })
      .then(() => null, (err) => err);

    assert.ok(refused instanceof DcaBusyError);
    assert.equal(refused.code, 'dca-busy');
    assert.equal(refused.status, 503);
    assert.equal(refused.statusCode, 503);
    assert.equal(refused.retryAfter, 1);
    assert.deepEqual(refused.headers, { 'Retry-After': '1' });
    assert.equal(isDcaBusy(refused), true);
    assert.equal(ran, false);
    assert.equal(getPendingWrites().length, pendingBefore);
  });

  it('applies the gateway-wide cap across funds, and a saturated fund does not block another', async () => {
    const funds = ['A-USD', 'B-USD', 'C-USD', 'D-USD'];
    for (const fund of funds) {
      for (let i = 0; i < MAX_FUND_OPERATIONS; i++) hold(EXCHANGE, fund);
    }
    await tick();
    assert.equal(_test.getOperationCounts().gateway, MAX_GATEWAY_OPERATIONS);

    // The gateway is full: even a fresh fund is refused.
    await assert.rejects(() => runFundWrite('test-excess', EXCHANGE, 'E-USD', async () => ({})), (err) => isDcaBusy(err));

    // Releasing one fund frees capacity for another fund while A is still saturated.
    await releaseAll();
    for (let i = 0; i < MAX_FUND_OPERATIONS; i++) hold(EXCHANGE, 'A-USD');
    await tick();
    await assert.rejects(() => runFundWrite('test-excess', EXCHANGE, 'A-USD', async () => ({})), (err) => isDcaBusy(err));
    const other = await runFundWrite('test-other', EXCHANGE, 'B-USD', async () => ({ ok: true }));
    assert.equal(other.ok, true);
    assert.equal(other.pair, 'B-USD');
  });

  it('returns every counter to zero after success, rejection and a synchronous throw', async () => {
    await runFundWrite('test-ok', EXCHANGE, PAIR, async () => ({}));
    assert.equal(_test.getOperationCounts().gateway, 0);
    assert.equal(_test.getOperationCounts().funds.size, 0);

    await assert.rejects(
      () => runFundWrite('test-reject', EXCHANGE, PAIR, async () => { throw new Error('boom'); }),
      /boom/
    );
    assert.equal(_test.getOperationCounts().gateway, 0);
    assert.equal(_test.getOperationCounts().funds.size, 0);

    await assert.rejects(
      () => runFundWrite('test-sync-throw', EXCHANGE, PAIR, () => { throw new Error('sync boom'); }),
      /sync boom/
    );
    assert.equal(_test.getOperationCounts().gateway, 0);
    assert.equal(_test.getOperationCounts().funds.size, 0);

    const again = await runFundWrite('test-after', EXCHANGE, PAIR, async () => ({}));
    assert.equal(again.pair, PAIR);
  });

  it('runs same-fund operations in admission order', async () => {
    const order = [];
    const first = deferred();
    const a = runFundWrite('test-order', EXCHANGE, PAIR, async () => { await first.promise; order.push('a'); return {}; });
    const b = runFundWrite('test-order', EXCHANGE, PAIR, async () => { order.push('b'); return {}; });
    const c = runFundWrite('test-order', EXCHANGE, PAIR, async () => { order.push('c'); return {}; });
    await tick();
    assert.deepEqual(order, []);
    first.resolve({});
    await Promise.all([a, b, c]);
    assert.deepEqual(order, ['a', 'b', 'c']);
  });

  it('stamps the resolved fund on the result', async () => {
    const result = await runFundWrite('test-pair', EXCHANGE, PAIR, async (fund) => ({ seen: fund }));
    assert.equal(result.pair, PAIR);
    assert.equal(result.seen, PAIR);
  });

  it('shows the operation to getPendingWrites under label:exchange::pair', async () => {
    const gate = deferred();
    const done = runFundWrite('test-label', EXCHANGE, PAIR, () => gate.promise);
    await tick();
    const label = `test-label:${fundKey(EXCHANGE, PAIR)}`;
    assert.ok(getPendingWrites().some((w) => w.label === label));
    gate.resolve({});
    await done;
    assert.equal(getPendingWrites().some((w) => w.label === label), false);
  });
});
