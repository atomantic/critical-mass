// @ts-check
// issue #472 — durable pending-placement intents.
//
// An order POST whose outcome we never learn (ambiguous response we cannot
// reconcile, or a crash between dispatch and response) used to leave either a
// plain `{success:false}` — the shape every caller reads as "safe to re-place
// next cycle" — or no record at all, because entry tracking starts only on
// success. Either way the next engine tick committed the same capital a second
// time against an order that may already be resting live on the exchange.
//
// These tests pin the durable half of the fix with no live exchange access:
// the intent is on disk BEFORE the request leaves the process, a persistence
// failure stops the submission, the record blocks every later placement for the
// fund (including after a restart), only a DEFINITIVE outcome clears it, and an
// operator adopt/discard is exactly-once.

const { exchangeAdapterFixture } = require('./helpers/exchange-adapter-fixture');
const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const fundPaths = require('../src/config/fund-paths');
const placementIntents = require('../src/storage/placement-intent-storage');
const { seedPlacementIntent } = require('./helpers/seed-placement-intent');
const { placeWithUnknownReconcile } = require('../src/storage/place-with-reconcile');
const { createOrderExecutor } = require('../src/engine/order-executor');

const EXCHANGE = 'coinbase';
// The client-id lookup is unavailable, so an unknown outcome stays pending.
const unreconcilableAdapter = { name: EXCHANGE, findOrderByClientOrderId: async () => { throw new Error('lookup unavailable'); } };
const PAIR = 'BTC-USDC';
const PRODUCT = 'BTC-USDC';
const executorConfig = { entryOffsetBps: 10, orderStaleMs: 30_000 };

/** @returns {import('../src/types').LimitBuyResult} */
const placed = (orderId, clientOrderId = 'test-client-id') => ({
  success: true, orderId, clientOrderId, status: 'OPEN', baseSize: 0.5, limitPrice: 100,
});

let tmpRoot;

/** Point every fund data path at a throwaway directory. */
beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'placement-intents-'));
  mock.method(fundPaths, 'getExchangeDataDir', () => path.join(tmpRoot, EXCHANGE));
});

afterEach(() => {
  mock.restoreAll();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

const intentsFile = () => placementIntents.getPlacementIntentsFile(EXCHANGE, PAIR);
const readIntents = () => placementIntents.loadPlacementIntents(EXCHANGE, PAIR);

/** The ambiguous-placement error shape every adapter throws (see #427). */
const unknownError = (clientOrderId) => Object.assign(new Error('socket hang up'), {
  status: 'unknown',
  unknownOutcome: true,
  clientOrderId,
});

const scope = (action = 'entry_bid', side = 'buy') => ({
  intent: { exchange: EXCHANGE, pair: PAIR, action, side, price: 100, size: 0.5, sizeUsdc: 50 },
});

/** Rewrite every persisted intent so it looks like another process wrote it. */
const simulateRestart = () => {
  const intents = readIntents().map(i => ({ ...i, instanceId: 'a-process-that-died' }));
  placementIntents.savePlacementIntents(intents, EXCHANGE, PAIR);
};

/**
 * Inject ENOSPC on placement-intent disk writes (both async `atomicWrite` via
 * `fs.promises.open(..., 'wx') -> handle.writeFile` and sync `atomicWriteSync`
 * via `fs.writeFileSync`). Optionally lets the first write succeed and allows
 * recovery via `heal()`.
 * @param {{allowFirst?: boolean}} [options]
 */
const failIntentWrites = ({ allowFirst = false } = {}) => {
  const originalOpen = fs.promises.open.bind(fs.promises);
  const originalWriteFileSync = fs.writeFileSync.bind(fs);
  let writeCalls = 0;
  let healed = false;
  const shouldFail = () => {
    writeCalls += 1;
    return !healed && !(allowFirst && writeCalls === 1);
  };
  mock.method(fs.promises, 'open', async (filePath, flags, mode) => {
    const handle = await originalOpen(filePath, flags, mode);
    if (flags === 'wx') {
      const originalHandleWriteFile = handle.writeFile.bind(handle);
      handle.writeFile = async (...args) => {
        if (shouldFail()) throw new Error('ENOSPC: no space left on device');
        return originalHandleWriteFile(...args);
      };
    }
    return handle;
  });
  mock.method(fs, 'writeFileSync', (...args) => {
    if (shouldFail()) throw new Error('ENOSPC: no space left on device');
    return originalWriteFileSync(...args);
  });
  return { heal: () => { healed = true; } };
};

describe('placement intent store', () => {
  it('persists an intent as dispatching, owned by this process', async () => {
    const recorded = await placementIntents.recordPlacementIntentIfUnblockedAsync({ exchange: EXCHANGE, pair: PAIR, action: 'entry_bid', side: 'buy', price: 100, size: 0.5 });
    assert.ok('intent' in recorded);
    const intent = /** @type {any} */ (recorded.intent);

    assert.ok(fs.existsSync(intentsFile()), 'the intent file exists immediately');
    const [persisted] = readIntents();
    assert.equal(persisted.id, intent.id);
    assert.equal(persisted.status, placementIntents.PLACEMENT_INTENT_STATUS.DISPATCHING);
    assert.equal(persisted.instanceId, placementIntents.PROCESS_INSTANCE_ID);
    assert.equal(persisted.action, 'entry_bid');
  });

  it('does not block on this process\'s own in-flight dispatch', async () => {
    await seedPlacementIntent({ exchange: EXCHANGE, pair: PAIR, action: 'take_profit', side: 'sell' });
    assert.deepEqual(placementIntents.getBlockingPlacementIntents(EXCHANGE, PAIR), [],
      'a concurrent placement in the same process must not be blocked by an in-flight sibling');
  });

  it('blocks on a dispatching intent left behind by a dead process (restart)', async () => {
    await seedPlacementIntent({ exchange: EXCHANGE, pair: PAIR, action: 'entry_bid', side: 'buy' });
    simulateRestart();

    const blocking = placementIntents.getBlockingPlacementIntents(EXCHANGE, PAIR);
    assert.equal(blocking.length, 1);
    assert.equal(blocking[0].status, placementIntents.PLACEMENT_INTENT_STATUS.DISPATCHING);
  });

  it('blocks on an unresolved intent regardless of which process wrote it', async () => {
    const intent = await seedPlacementIntent({ exchange: EXCHANGE, pair: PAIR, action: 'entry_bid', side: 'buy' });
    await placementIntents.markPlacementIntentUnresolvedAsync(EXCHANGE, PAIR, intent.id, { clientOrderId: 'coid-1', reason: 'lookup failed' });

    const blocking = placementIntents.getBlockingPlacementIntents(EXCHANGE, PAIR);
    assert.equal(blocking.length, 1);
    assert.equal(blocking[0].clientOrderId, 'coid-1');
  });

  it('resolves exactly once — a second resolve is a no-op', async () => {
    const intent = await seedPlacementIntent({ exchange: EXCHANGE, pair: PAIR, action: 'entry_bid', side: 'buy' });

    assert.equal(placementIntents.resolvePlacementIntent(EXCHANGE, PAIR, intent.id)?.id, intent.id);
    assert.equal(placementIntents.resolvePlacementIntent(EXCHANGE, PAIR, intent.id), null,
      'whoever removes the row owns the recovery; a duplicate call must find nothing');
    assert.deepEqual(readIntents(), []);
  });

  it('scopes intents per fund — one fund never blocks another', async () => {
    await seedPlacementIntent({ exchange: EXCHANGE, pair: PAIR, action: 'entry_bid', side: 'buy' });
    simulateRestart();

    assert.equal(placementIntents.getBlockingPlacementIntents(EXCHANGE, PAIR).length, 1);
    assert.deepEqual(placementIntents.getBlockingPlacementIntents(EXCHANGE, 'ETH-USDC'), []);
  });

  it('fails closed on a corrupt intent file instead of reading it as empty', async () => {
    fs.mkdirSync(path.dirname(intentsFile()), { recursive: true });
    fs.writeFileSync(intentsFile(), '{ not json');

    assert.throws(() => readIntents(), /corrupted or unreadable/);
    const blocking = placementIntents.getBlockingPlacementIntents(EXCHANGE, PAIR);
    assert.equal(blocking.length, 1, 'an unreadable file must block placements, never wave them through');
    assert.equal(blocking[0].id, 'unreadable-intent-file');

    const fixedNow = 1_700_000_000_000;
    const described = placementIntents.describePlacementIntents(EXCHANGE, PAIR, fixedNow);
    assert.equal(described.length, 1);
    const {
      ageMs,
      needsAttention,
      recoveryHint,
      createdAt: describedCreatedAt,
      updatedAt: describedUpdatedAt,
      ...describedCore
    } = described[0];
    const {
      createdAt: blockingCreatedAt,
      updatedAt: blockingUpdatedAt,
      ...blockingCore
    } = blocking[0];

    assert.deepEqual(describedCore, blockingCore, 'blocking and diagnostic unreadable rows must share core fields');
    assert.equal(typeof blockingCreatedAt, 'number');
    assert.equal(blockingUpdatedAt, blockingCreatedAt);
    assert.equal(describedCreatedAt, fixedNow);
    assert.equal(describedUpdatedAt, fixedNow);
    assert.equal(ageMs, 0);
    assert.equal(needsAttention, true);
    assert.match(recoveryHint, /placement-intents\.json/);

    // Omitted pair must normalize to null (not undefined) in both callers.
    const defaultFile = placementIntents.getPlacementIntentsFile(EXCHANGE);
    fs.mkdirSync(path.dirname(defaultFile), { recursive: true });
    fs.writeFileSync(defaultFile, '{ not json');
    assert.equal(placementIntents.getBlockingPlacementIntents(EXCHANGE)[0].pair, null);
    assert.equal(placementIntents.describePlacementIntents(EXCHANGE, undefined, fixedNow)[0].pair, null);
  });

  it('annotates unresolved intents for the operator with a recovery instruction', async () => {
    const withId = await seedPlacementIntent({ exchange: EXCHANGE, pair: PAIR, action: 'entry_bid', side: 'buy', size: 0.5, price: 100 });
    await placementIntents.markPlacementIntentUnresolvedAsync(EXCHANGE, PAIR, withId.id, { clientOrderId: 'coid-7', reason: 'lookup failed' });
    const noId = await seedPlacementIntent({ exchange: EXCHANGE, pair: PAIR, action: 'take_profit', side: 'sell', size: 0.4, price: 120 });

    const described = placementIntents.describePlacementIntents(EXCHANGE, PAIR);
    const unresolved = described.find(i => i.id === withId.id);
    const dispatching = described.find(i => i.id === noId.id);

    assert.equal(unresolved.needsAttention, true);
    assert.match(unresolved.recoveryHint, /coid-7/);
    assert.equal(dispatching.needsAttention, false, 'a freshly dispatched placement is reported but not flagged');
    assert.match(dispatching.recoveryHint, /No client order id/);
  });

  it('flags a crash-leftover dispatch for the operator immediately, not after a grace period', async () => {
    await seedPlacementIntent({ exchange: EXCHANGE, pair: PAIR, action: 'entry_bid', side: 'buy' });
    simulateRestart();

    // A crash-and-restart can complete in under a second, so an age-based rule
    // would wave through exactly the case that matters.
    const [described] = placementIntents.describePlacementIntents(EXCHANGE, PAIR);
    assert.equal(described.needsAttention, true);
    assert.ok(described.ageMs < 60_000, 'flagged well inside any plausible grace period');
  });

  it('async intent helpers use non-blocking fs.promises and atomicWrite instead of sync file I/O', async () => {
    // Prime cache on missing file so we also verify cache invalidation across async writes.
    assert.deepEqual(readIntents(), []);

    const existsSpy = mock.method(fs, 'existsSync');
    const readSyncSpy = mock.method(fs, 'readFileSync');
    const writeSyncSpy = mock.method(fs, 'writeFileSync');
    const fsyncSyncSpy = mock.method(fs, 'fsyncSync');
    const readAsyncSpy = mock.method(fs.promises, 'readFile');
    const mkdirAsyncSpy = mock.method(fs.promises, 'mkdir');
    const openAsyncSpy = mock.method(fs.promises, 'open');

    const recorded = await placementIntents.recordPlacementIntentIfUnblockedAsync({
      exchange: EXCHANGE, pair: PAIR, action: 'entry_bid', side: 'buy', price: 100, size: 0.5,
    });
    assert.equal(recorded.blocked, false);
    const intent = /** @type {any} */ (recorded).intent;

    const updated = await placementIntents.updatePlacementIntentAsync(EXCHANGE, PAIR, intent.id, { clientOrderId: 'coid-async' });
    assert.equal(updated?.clientOrderId, 'coid-async');

    const unresolved = await placementIntents.markPlacementIntentUnresolvedAsync(EXCHANGE, PAIR, intent.id, {
      clientOrderId: 'coid-async', reason: 'timeout',
    });
    assert.equal(unresolved?.status, placementIntents.PLACEMENT_INTENT_STATUS.UNRESOLVED);

    const removed = await placementIntents.resolvePlacementIntentAsync(EXCHANGE, PAIR, intent.id);
    assert.equal(removed?.id, intent.id);

    assert.equal(existsSpy.mock.callCount(), 0, 'async helpers must not call fs.existsSync');
    assert.equal(readSyncSpy.mock.callCount(), 0, 'async helpers must not call fs.readFileSync');
    assert.equal(writeSyncSpy.mock.callCount(), 0, 'async helpers must not fall back to atomicWriteSync/fs.writeFileSync');
    assert.equal(fsyncSyncSpy.mock.callCount(), 0, 'async helpers must not call fs.fsyncSync');

    assert.equal(readAsyncSpy.mock.callCount(), 4, 'each async helper reads fresh via fs.promises.readFile');
    assert.equal(mkdirAsyncSpy.mock.callCount(), 4, 'each async write ensures directory via fs.promises.mkdir');
    const wxOpens = openAsyncSpy.mock.calls.filter(c => c.arguments[1] === 'wx');
    assert.equal(wxOpens.length, 4, 'each async write publishes via atomicWrite (fs.promises.open with wx)');

    // Cache must reflect the empty file after resolvePlacementIntentAsync.
    assert.deepEqual(readIntents(), []);
  });

  it('keeps retainedIntentIds intact when resolvePlacementIntentAsync fails its write', async () => {
    const disk = failIntentWrites({ allowFirst: true });
    const recorded = await placementIntents.recordPlacementIntentIfUnblockedAsync({
      exchange: EXCHANGE, pair: PAIR, action: 'entry_bid', side: 'buy', price: 100, size: 0.5,
    });
    assert.equal(recorded.blocked, false);
    const intent = /** @type {any} */ (recorded).intent;
    placementIntents.retainPlacementIntentInProcess(intent.id);

    await assert.rejects(
      () => placementIntents.resolvePlacementIntentAsync(EXCHANGE, PAIR, intent.id),
      /ENOSPC/,
    );
    assert.equal(placementIntents.isBlockingPlacementIntent(intent), true, 'retained intent stays blocking after failed async resolve');

    disk.heal();
    const removed = await placementIntents.resolvePlacementIntentAsync(EXCHANGE, PAIR, intent.id);
    assert.equal(removed?.id, intent.id);
    assert.equal(placementIntents.isBlockingPlacementIntent(intent), false, 'retained intent clears only after async resolve write succeeds');
  });

  it('avoids same-process Atomics.wait deadlock when sync callers run while an async helper holds the lock', async () => {
    const staleIntent = await seedPlacementIntent({
      exchange: EXCHANGE, pair: PAIR, action: 'entry_bid', side: 'buy', price: 100, size: 0.5,
    });
    placementIntents.deferPlacementIntentRemoval(EXCHANGE, PAIR, staleIntent.id);

    /** @type {PromiseWithResolvers<void>} */
    const { promise: writeStarted, resolve: signalWriteStarted } = Promise.withResolvers();
    /** @type {PromiseWithResolvers<void>} */
    const { promise: writeGate, resolve: releaseWrite } = Promise.withResolvers();

    const originalOpen = fs.promises.open.bind(fs.promises);
    let gated = false;
    mock.method(fs.promises, 'open', async (filePath, flags, mode) => {
      if (!gated && flags === 'wx') {
        gated = true;
        signalWriteStarted();
        await writeGate;
      }
      return originalOpen(filePath, flags, mode);
    });

    const pendingRecord = placementIntents.recordPlacementIntentIfUnblockedAsync({
      exchange: EXCHANGE, pair: PAIR, action: 'take_profit', side: 'sell', price: 110, size: 0.5,
    });

    try {
      await writeStarted;

      const t0 = Date.now();
      const blocking = placementIntents.getBlockingPlacementIntents(EXCHANGE, PAIR);
      const elapsedBlockingMs = Date.now() - t0;
      assert.deepEqual(blocking, []);
      assert.ok(elapsedBlockingMs < 1_000, `getBlockingPlacementIntents must return immediately without blocking (took ${elapsedBlockingMs}ms)`);
      assert.deepEqual(readIntents().map(i => i.id), [staleIntent.id],
        'deferred removal must stay queued while the async lock is held');

      const t1 = Date.now();
      assert.throws(
        () => placementIntents.resolvePlacementIntent(EXCHANGE, PAIR, staleIntent.id),
        /Cannot synchronously acquire placement-intents lock while held asynchronously in this process/,
      );
      const elapsedResolveMs = Date.now() - t1;
      assert.ok(elapsedResolveMs < 1_000, `resolvePlacementIntent must fail fast without Atomics.wait spin (took ${elapsedResolveMs}ms)`);

      releaseWrite();
      const recorded = await pendingRecord;
      assert.equal(recorded.blocked, false);
      const newIntent = /** @type {any} */ (recorded).intent;
      assert.equal(fs.existsSync(`${intentsFile()}.lock`), false, 'async lock must be released once write finishes');

      // Now that the async lock has released, the next blocking check flushes the deferred removal.
      assert.deepEqual(placementIntents.getBlockingPlacementIntents(EXCHANGE, PAIR), []);
      assert.deepEqual(readIntents().map(i => i.id), [newIntent.id],
        'deferred removal must flush on the next getBlockingPlacementIntents call after async lock release');
    } finally {
      releaseWrite();
      await pendingRecord.catch(() => {});
      placementIntents.getBlockingPlacementIntents(EXCHANGE, PAIR);
    }
  });
});

describe('accepted post-only buy ownership', () => {
  for (const kind of ['entry', 'ladder']) {
    it(`keeps the accepted ${kind} intent blocking when its owner cannot save`, async () => {
      let dispatches = 0;
      let lookups = 0;
      const executor = createOrderExecutor(EXCHANGE, executorConfig, exchangeAdapterFixture({
        name: EXCHANGE,
        placeLimitBuy: async () => { dispatches++; return placed('accepted-buy'); },
        getOrder: async () => { lookups++; return { status: 'OPEN', filledSize: 0 }; },
      }), PRODUCT, {}, PAIR);
      const seen = [];
      const options = {
        onAccepted: ({ orderId }) => {
          seen.push([orderId, readIntents().length, executor.getPendingCounts().total]);
          throw new Error('ENOSPC');
        },
      };
      const levels = [0, 1].map(index => ({ index, price: 100 - index, assetQty: 0.5, sizeUsdc: 50 }));
      const result = kind === 'entry'
        ? await executor.placeEntryBid(50, 100, 101, 0, null, null, options)
        : await executor.placeLadderOrders(levels, options);

      assert.deepEqual(seen, [['accepted-buy', 1, 1]]);
      assert.equal(result.pending, true);
      assert.equal(dispatches, 1);
      assert.equal(lookups, 0);
      assert.equal(executor.getPendingCounts().total, 0);
      assert.deepEqual(placementIntents.getBlockingPlacementIntents(EXCHANGE, PAIR).map(intent => intent.orderId), ['accepted-buy']);
    });
  }
});

describe('ladder placement halts on an unresolved rung', () => {
  it('stops the ladder instead of reporting the rung as an ordinary failure', async () => {
    const dispatched = [];
    const adapter = {
      name: EXCHANGE,
      placeLimitBuy: async (_product, qty, price) => {
        dispatched.push(price);
        if (dispatched.length === 1) return placed('rung-1');
        // The client-id lookup is unavailable — unreconcilable.
        throw unknownError('coid-rung-2');
      },
      findOrderByClientOrderId: async () => { throw new Error('lookup unavailable'); },
      getOrder: async () => ({ status: 'OPEN', filledSize: 0 }),
    };
    const executor = createOrderExecutor(EXCHANGE, executorConfig, exchangeAdapterFixture(adapter), PRODUCT, {}, PAIR);

    const result = await executor.placeLadderOrders([
      { index: 0, price: 100, sizeUsdc: 50, assetQty: 0.5 },
      { index: 1, price: 99, sizeUsdc: 50, assetQty: 0.5 },
      { index: 2, price: 98, sizeUsdc: 50, assetQty: 0.5 },
    ]);

    assert.equal(result.pending, true, 'a thrown reconcile must not be folded into a clean failure');
    assert.equal(result.orders.length, 1);
    assert.equal(dispatched.length, 2, 'the ladder stops at the unresolved rung — later rungs are never submitted');
    assert.equal(placementIntents.getBlockingPlacementIntents(EXCHANGE, PAIR).length, 1);
  });
});

describe('placeWithUnknownReconcile — intent is durable before dispatch', () => {
  it('persists the intent BEFORE the placement leaves the process', async () => {
    let intentsAtDispatch = null;
    const adapter = { name: EXCHANGE };

    const result = await placeWithUnknownReconcile(exchangeAdapterFixture(adapter), PRODUCT, async () => {
      intentsAtDispatch = readIntents();
      return placed('ok-1');
    }, scope());

    assert.equal(result.success, true);
    assert.equal(intentsAtDispatch.length, 1, 'a crash in the dispatch window must find a record already on disk');
    assert.equal(intentsAtDispatch[0].action, 'entry_bid');
    assert.deepEqual(readIntents(), [], 'a definitive success clears the intent');
  });

  it('does not submit the order when the intent cannot be persisted', async () => {
    let submitted = 0;
    failIntentWrites();

    const result = await placeWithUnknownReconcile(exchangeAdapterFixture(unreconcilableAdapter), PRODUCT, async () => {
      submitted++;
      return placed('must-not-happen');
    }, scope());

    assert.equal(submitted, 0, 'an order dispatched with no durable record is the exact failure this guards');
    assert.equal(result.success, false);
    assert.ok('intentPersistenceFailed' in result);
    assert.equal(result.intentPersistenceFailed, true);
  });

  it('clears the intent on a definitive exchange rejection', async () => {
    const rejection = Object.assign(new Error('INVALID_PRICE'), { status: 'error' });

    await assert.rejects(
      () => placeWithUnknownReconcile(exchangeAdapterFixture(unreconcilableAdapter), PRODUCT, async () => { throw rejection; }, scope()),
      /INVALID_PRICE/,
    );
    assert.deepEqual(readIntents(), [], 'the exchange never took the order — the fund must not stay blocked');
  });

  it('clears the intent when the exchange positively never received the order', async () => {
    const adapter = { name: EXCHANGE, findOrderByClientOrderId: async () => null };

    const result = await placeWithUnknownReconcile(exchangeAdapterFixture(adapter), PRODUCT, async () => { throw unknownError('coid-absent'); }, {
      ...scope(), retryDelaysMs: [],
    });

    assert.equal(result.success, false);
    assert.notEqual(result.pending, true, 'a positive not-found is definitive, not pending');
    assert.deepEqual(readIntents(), []);
  });

  it('clears the intent when an ambiguous placement is reconciled and adopted', async () => {
    let submissions = 0;
    const adapter = {
      name: EXCHANGE,
      findOrderByClientOrderId: async () => ({ orderId: 'real-1', status: 'OPEN' }),
    };

    const result = await placeWithUnknownReconcile(exchangeAdapterFixture(adapter), PRODUCT, async () => {
      submissions++;
      throw unknownError('coid-live');
    }, { ...scope(), retryDelaysMs: [] });

    assert.equal(submissions, 1, 'the placement thunk is never re-invoked');
    assert.equal(result.success, true);
    assert.ok('reconciled' in result);
    assert.equal(result.reconciled, true);
    assert.deepEqual(readIntents(), [], 'adoption is a definitive outcome');
  });

  it('retries an empty first lookup and adopts the order once it is listed', async () => {
    let lookups = 0;
    const adapter = {
      name: EXCHANGE,
      findOrderByClientOrderId: async () => (++lookups === 1 ? null : { orderId: 'late-listed-1', status: 'OPEN' }),
    };

    const result = await placeWithUnknownReconcile(exchangeAdapterFixture(adapter), PRODUCT, async () => { throw unknownError('coid-late'); }, {
      ...scope(), retryDelaysMs: [0],
    });

    assert.equal(lookups, 2, 'the empty first read is retried once');
    assert.equal(result.success, true);
    assert.ok('reconciled' in result);
    assert.equal(result.reconciled, true);
    assert.equal('orderId' in result && result.orderId, 'late-listed-1');
    assert.deepEqual(readIntents(), []);
  });

  it('passes the dispatch time to the immediate client-id lookup', async () => {
    const seen = [];
    const adapter = {
      name: EXCHANGE,
      findOrderByClientOrderId: async (_clientOrderId, _productId, options) => { seen.push(options); return { orderId: 'placed-at-1', status: 'OPEN' }; },
    };
    // A pinned clock that moves while the dispatch is in flight: the lookup must
    // carry the dispatch instant, not the later instant it runs at.
    let now = 1_000_000;
    mock.method(Date, 'now', () => now);
    await placeWithUnknownReconcile(exchangeAdapterFixture(adapter), PRODUCT, async () => { now += 5_000; throw unknownError('coid-placed-at'); }, {
      ...scope(), retryDelaysMs: [],
    });

    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.placedAt, 1_000_000, 'the lookup is scoped to the dispatch time, not the lookup time');
  });
});

// ---------------------------------------------------------------------------
// #710 — a post-acceptance intent-cleanup failure must not masquerade as a
// placement failure. `clearIntent()` is pure local housekeeping (a disk
// write) that runs AFTER the exchange-side outcome is already known; if that
// write throws (disk full, permission error), the caller must still get the
// real outcome it already has, not an unrelated disk-write exception.
// ---------------------------------------------------------------------------
describe('placeWithUnknownReconcile — a post-outcome intent-cleanup failure never masks the real result (issue #710)', () => {
  it('still returns the successful placement when clearing the intent afterward fails', async () => {
    // Call 1 is the pre-dispatch intent record write — let it succeed
    // normally so the placement can actually be attempted. Every write after
    // that (i.e. the post-success clearIntent -> resolvePlacementIntentAsync ->
    // savePlacementIntentsAsync write) simulates a disk failure.
    failIntentWrites({ allowFirst: true });

    const result = await placeWithUnknownReconcile(exchangeAdapterFixture(unreconcilableAdapter), PRODUCT, async () => (
      placed('ok-710')
    ), scope());

    assert.equal(result.success, true, 'a housekeeping write failure must not swallow a genuine placement success');
    assert.equal(result.orderId, 'ok-710');
    const [stale] = readIntents();
    assert.ok(stale, 'the intent stays on disk (stale) while clearing it keeps failing');
    assert.equal(stale.action, 'entry_bid');
  });

  it('still rethrows the real rejection error when clearing the intent afterward fails', async () => {
    failIntentWrites({ allowFirst: true });
    const rejection = Object.assign(new Error('INVALID_PRICE'), { status: 'error' });

    await assert.rejects(
      () => placeWithUnknownReconcile(exchangeAdapterFixture(unreconcilableAdapter), PRODUCT, async () => { throw rejection; }, scope()),
      /INVALID_PRICE/,
      'the genuine rejection error must surface, not a housekeeping disk error',
    );
  });

  it('still returns the adopted order when clearing the intent afterward fails (reconciled adoption)', async () => {
    failIntentWrites({ allowFirst: true });
    const adapter = {
      name: EXCHANGE,
      findOrderByClientOrderId: async () => ({ orderId: 'real-710', status: 'OPEN' }),
    };

    const result = await placeWithUnknownReconcile(exchangeAdapterFixture(adapter), PRODUCT, async () => {
      throw unknownError('coid-710-adopt');
    }, { ...scope(), retryDelaysMs: [] });

    assert.equal(result.success, true, 'a housekeeping write failure must not swallow a reconciled adoption');
    assert.ok('reconciled' in result);
    assert.equal(result.reconciled, true);
    assert.equal(result.orderId, 'real-710');
    const [stale] = readIntents();
    assert.ok(stale, 'the intent stays on disk (stale) while clearing it keeps failing');
  });

  it('still returns the definitive not-found failure when clearing the intent afterward fails (reconciled not-found)', async () => {
    failIntentWrites({ allowFirst: true });
    const adapter = { name: EXCHANGE, findOrderByClientOrderId: async () => null };

    const result = await placeWithUnknownReconcile(exchangeAdapterFixture(adapter), PRODUCT, async () => {
      throw unknownError('coid-710-notfound');
    }, { ...scope(), retryDelaysMs: [] });

    assert.equal(result.success, false, 'a positive not-found is still a definitive (non-throwing) failure');
    assert.notEqual(result.pending, true, 'a positive not-found is definitive, not pending, even when clearing the intent afterward fails');
    const [stale] = readIntents();
    assert.ok(stale, 'the intent stays on disk (stale) while clearing it keeps failing');
  });
});

describe('placeWithUnknownReconcile — a failed post-outcome cleanup is retried once the disk recovers', () => {
  /** Let the pre-dispatch intent write through, then fail writes until `heal()`. */
  const failWritesAfterFirst = () => failIntentWrites({ allowFirst: true });

  it('removes a rejected placement\'s intent on the next blocking check, before a restart can strand it', async () => {
    const disk = failWritesAfterFirst();
    const rejection = Object.assign(new Error('InsufficientFunds'), { status: 'error' });

    await assert.rejects(
      () => placeWithUnknownReconcile(exchangeAdapterFixture(unreconcilableAdapter), PRODUCT, async () => { throw rejection; }, scope()),
      /InsufficientFunds/,
    );
    assert.equal(readIntents().length, 1, 'the clear failed, so the row is still on disk');

    assert.equal(placementIntents.getBlockingPlacementIntents(EXCHANGE, PAIR).length, 0, 'still our own dispatch, so not blocking');
    assert.equal(readIntents().length, 1, 'removal stays queued while writes keep failing');

    disk.heal();
    assert.equal(placementIntents.getBlockingPlacementIntents(EXCHANGE, PAIR).length, 0);
    assert.equal(readIntents().length, 0, 'the deferred removal lands once the disk accepts writes');

    simulateRestart();
    assert.equal(placementIntents.getBlockingPlacementIntents(EXCHANGE, PAIR).length, 0, 'nothing is left for a restarted process to block on');
  });

  it('removes an accepted placement\'s intent once the disk recovers', async () => {
    const disk = failWritesAfterFirst();

    const result = await placeWithUnknownReconcile(exchangeAdapterFixture(unreconcilableAdapter), PRODUCT, async () => (
      placed('ok-deferred')
    ), scope());
    assert.equal(result.success, true);
    assert.equal(readIntents().length, 1);

    disk.heal();
    placementIntents.getBlockingPlacementIntents(EXCHANGE, PAIR);
    assert.equal(readIntents().length, 0);
  });
});

describe('placeWithUnknownReconcile — unreconcilable outcomes stay pending', () => {
  it('holds the intent pending when there is no way to reconcile', async () => {
    // No findOrderByClientOrderId — the adapter cannot look the order up at all.
    const result = await placeWithUnknownReconcile(exchangeAdapterFixture(unreconcilableAdapter), PRODUCT, async () => { throw unknownError('coid-2'); }, scope());

    assert.equal(result.success, false);
    assert.equal(result.pending, true, 'must NOT be an ordinary failure — that shape means "safe to re-place"');

    const [persisted] = readIntents();
    assert.equal(persisted.status, placementIntents.PLACEMENT_INTENT_STATUS.UNRESOLVED);
    assert.equal(persisted.clientOrderId, 'coid-2');
  });

  it('holds the intent pending when the reconcile lookup itself fails', async () => {
    const adapter = {
      name: EXCHANGE,
      findOrderByClientOrderId: async () => { throw new Error('429 rate limited'); },
    };

    const result = await placeWithUnknownReconcile(exchangeAdapterFixture(adapter), PRODUCT, async () => { throw unknownError('coid-3'); }, {
      ...scope(), retryDelaysMs: [],
    });

    assert.equal(result.pending, true, '"we could not check" is never "it isn\'t there"');
    assert.equal(readIntents()[0].status, placementIntents.PLACEMENT_INTENT_STATUS.UNRESOLVED);
  });

  it('refuses every later placement on the fund while an intent is unresolved', async () => {
    await placeWithUnknownReconcile(exchangeAdapterFixture(unreconcilableAdapter), PRODUCT, async () => { throw unknownError('coid-4'); }, scope());

    // Second tick: a different action on the same fund must also be refused —
    // the unknown order may be holding this fund's capital either way.
    let submitted = 0;
    const retry = await placeWithUnknownReconcile(exchangeAdapterFixture(unreconcilableAdapter), PRODUCT, async () => {
      submitted++;
      return placed('second-order');
    }, scope('take_profit', 'sell'));

    assert.equal(submitted, 0, 'repeated ticks must not submit a replacement');
    assert.equal(retry.success, false);
    assert.equal(retry.pending, true);
    assert.ok(retry.blockedByIntentId, 'the refusal names the intent that must be reconciled');
    assert.equal(readIntents().length, 1, 'a refused placement adds no second intent row');
  });

  it('keeps refusing after a restart (the guard lives on disk, not in memory)', async () => {
    let submitted = 0;
    await placeWithUnknownReconcile(exchangeAdapterFixture(unreconcilableAdapter), PRODUCT, async () => {
      submitted++;
      throw unknownError('coid-5');
    }, scope());
    assert.equal(submitted, 1);

    simulateRestart();

    const afterRestart = await placeWithUnknownReconcile(exchangeAdapterFixture(unreconcilableAdapter), PRODUCT, async () => {
      submitted++;
      return placed('post-restart');
    }, scope());

    assert.equal(submitted, 1, 'a restarted process must not re-place against an unresolved intent');
    assert.equal(afterRestart.pending, true);
  });

  it('a crash inside the dispatch window blocks the restarted process', async () => {
    // Simulate the crash: the intent is written, the POST goes out, and the
    // process dies before any response is processed.
    await seedPlacementIntent({ exchange: EXCHANGE, pair: PAIR, action: 'entry_bid', side: 'buy', price: 100, size: 0.5 });
    simulateRestart();

    let submitted = 0;
    const result = await placeWithUnknownReconcile(exchangeAdapterFixture(unreconcilableAdapter), PRODUCT, async () => {
      submitted++;
      return placed('would-double-spend');
    }, scope());

    assert.equal(submitted, 0);
    assert.equal(result.pending, true);
  });

  it('resumes placing once the intent is resolved', async () => {
    await placeWithUnknownReconcile(exchangeAdapterFixture(unreconcilableAdapter), PRODUCT, async () => { throw unknownError('coid-6'); }, scope());
    const [blocked] = readIntents();
    placementIntents.resolvePlacementIntent(EXCHANGE, PAIR, blocked.id);

    const result = await placeWithUnknownReconcile(exchangeAdapterFixture(unreconcilableAdapter), PRODUCT, async () => placed('resumed-1'), scope());
    assert.equal(result.success, true);
    assert.equal(result.orderId, 'resumed-1');
  });

  it('leaves unscoped placements (no fund) on the legacy path', async () => {
    const result = await placeWithUnknownReconcile(exchangeAdapterFixture(unreconcilableAdapter), PRODUCT, async () => placed('unscoped'));
    assert.equal(result.orderId, 'unscoped');
    assert.equal(fs.existsSync(intentsFile()), false, 'no fund scope, no intent file');
  });
});

describe('placeWithUnknownReconcile — a body TP is not held by a stuck buy (#3051)', () => {
  /** Leave a crash-stranded intent from a dead process. */
  const strand = async (action, side) => {
    await seedPlacementIntent({ exchange: EXCHANGE, pair: PAIR, action, side, price: 100, size: 0.5, clientOrderId: `stranded-${action}` });
    simulateRestart();
  };
  const tpScope = () => ({ intent: { ...scope('body_tp', 'sell').intent, bodyId: 'body-1' } });
  const attempt = async (placeScope) => {
    let submitted = 0;
    const result = await placeWithUnknownReconcile(exchangeAdapterFixture(unreconcilableAdapter), PRODUCT, async () => {
      submitted++;
      return placed('tp-1');
    }, placeScope);
    return { result, submitted };
  };

  it('places a body TP while every blocking intent is a buy, and leaves those intents blocking', async () => {
    await strand('entry_bid', 'buy');
    await strand('ladder_entry', 'buy');
    const { result, submitted } = await attempt(tpScope());
    assert.equal(submitted, 1);
    assert.equal(result.success, true);
    assert.deepEqual(readIntents().map(i => i.action).sort(), ['entry_bid', 'ladder_entry'], 'only the TP\'s own intent is cleared');
  });

  it('still refuses a new entry buy while the buy intent is unresolved', async () => {
    await strand('entry_bid', 'buy');
    const { result, submitted } = await attempt(scope('entry_bid', 'buy'));
    assert.equal(submitted, 0);
    assert.equal(result.pending, true);
  });

  for (const [label, action, side] of [
    ['a sell-side body TP', 'body_tp', 'sell'],
    ['a legacy take-profit', 'take_profit', 'sell'],
    ['a buy action recorded as a sell', 'entry_bid', 'sell'],
  ]) {
    it(`still refuses a body TP behind ${label} intent`, async () => {
      await strand('entry_bid', 'buy');
      await strand(action, side);
      const { result, submitted } = await attempt(tpScope());
      assert.equal(submitted, 0);
      assert.equal(result.pending, true);
    });
  }

  it('still refuses a body TP when the intent file cannot be read', async () => {
    fs.mkdirSync(path.dirname(intentsFile()), { recursive: true });
    fs.writeFileSync(intentsFile(), '{not json');
    const { result, submitted } = await attempt(tpScope());
    assert.equal(submitted, 0);
    assert.equal(result.pending, true);
  });
});

describe('operator adoption is exactly once', () => {
  const executorFor = () => createOrderExecutor(EXCHANGE, executorConfig, exchangeAdapterFixture({ name: EXCHANGE }), PRODUCT, {}, PAIR);

  it('adopts an entry order into pending tracking, then refuses to adopt it twice', async () => {
    const executor = executorFor();
    const intent = { action: 'entry_bid', price: 100, size: 0.5, sizeUsdc: 50, createdAt: 1000 };

    const first = executor.adoptPlacement({ orderId: 'adopted-1' }, intent);
    assert.equal(first.tracked, true);
    assert.equal(executor.getPendingCounts().entries, 1);

    const second = executor.adoptPlacement({ orderId: 'adopted-1' }, intent);
    assert.equal(second.tracked, false, 'a duplicate adoption would double-count the fill');
    assert.equal(executor.getPendingCounts().entries, 1);
  });

  describe('adopted entry stale window', () => {
    const adoptWith = (config, intent) => {
      const delays = [];
      mock.method(global, 'setTimeout', (fn, ms) => { delays.push(ms); return { unref() {}, ref() {} }; });
      mock.method(global, 'clearTimeout', () => {});
      try {
        const executor = createOrderExecutor(EXCHANGE, config, exchangeAdapterFixture({ name: EXCHANGE }), PRODUCT, {}, PAIR);
        executor.adoptPlacement({ orderId: 'adopted-stale' }, { action: 'entry_bid', price: 100, size: 0.5, sizeUsdc: 50, createdAt: Date.now(), ...intent });
        return delays;
      } finally {
        mock.restoreAll();
      }
    };

    it('re-arms with the adaptive staleMs carried on the intent, not the floor', async () => {
      const delays = adoptWith({ orderStaleMs: 60_000, maxIntervalMs: 600_000 }, { staleMs: 300_000 });
      assert.equal(delays.length, 1);
      assert.ok(delays[0] > 290_000 && delays[0] <= 300_000, `expected ~300s window, got ${delays[0]}`);
    });

    it('falls back to max(orderStaleMs, maxIntervalMs) for an intent without staleMs', async () => {
      const delays = adoptWith({ orderStaleMs: 60_000, maxIntervalMs: 600_000 }, {});
      assert.equal(delays.length, 1);
      assert.ok(delays[0] > 590_000 && delays[0] <= 600_000, `expected ~600s window, got ${delays[0]}`);
    });
  });

  it('adopts a body TP through the same tracking a normal placement uses', async () => {
    const executor = executorFor();
    const result = executor.adoptPlacement({ orderId: 'tp-9' }, { action: 'body_tp', bodyId: 'body-1', price: 120, size: 0.4 });

    assert.equal(result.tracked, true);
    assert.equal(executor.isBodyTpOrder('tp-9'), true);
    assert.equal(executor._test.getBodyByTpOrderId('tp-9')?.bodyId, 'body-1');
  });

  it('refuses to track an intent whose action maps to no order type', async () => {
    const executor = executorFor();
    const result = executor.adoptPlacement({ orderId: 'x-1' }, { action: 'dca_buy' });
    assert.equal(result.tracked, false);
    assert.equal(executor.getPendingCounts().entries, 0);
  });
});

// ---------------------------------------------------------------------------
// issue #963 — accepted-order handoff. The dispatch intent is released only
// after the owner has durably taken the accepted order; a handoff failure keeps
// it blocking and is reported as pending, never as a rejection.
// ---------------------------------------------------------------------------
describe('placeWithUnknownReconcile accepted-order handoff (issue #963)', () => {
  const accepted = async () => placed('ord-1', 'coid-1');

  it('runs the handoff while the intent is still on disk, then clears it', async () => {
    let intentsDuringHandoff = null;
    const result = await placeWithUnknownReconcile(exchangeAdapterFixture(unreconcilableAdapter), PRODUCT, accepted, {
      ...scope('dca_buy'),
      onAccepted: (placement) => {
        assert.equal(placement.orderId, 'ord-1');
        intentsDuringHandoff = readIntents().length;
      },
    });

    assert.equal(result.success, true);
    assert.equal(intentsDuringHandoff, 1, 'no window where the accepted order has neither record');
    assert.deepEqual(readIntents(), []);
  });

  it('keeps the intent blocking and returns pending when the handoff fails', async () => {
    const result = await placeWithUnknownReconcile(exchangeAdapterFixture(unreconcilableAdapter), PRODUCT, accepted, {
      ...scope('dca_buy'),
      onAccepted: () => { throw new Error('disk full'); },
    });

    assert.equal(result.success, false);
    assert.equal(result.pending, true, 'an accepted order is never reported as a rejection');
    assert.ok('handoffFailed' in result);
    assert.equal(result.handoffFailed, true);
    assert.equal(result.orderId, 'ord-1');
    const [row] = readIntents();
    assert.equal(row.status, 'unresolved');
    assert.equal(row.orderId, 'ord-1');
    assert.equal(row.clientOrderId, 'coid-1');
    assert.equal(placementIntents.getBlockingPlacementIntents(EXCHANGE, PAIR).length, 1);
  });

  it('keeps a fund blocked in this process when the handoff fails and its unresolved write also fails', async () => {
    // Call 1 is the pre-dispatch intent. The handoff throws and the unresolved-marking write fails too, so the
    // disk row still reads as this process's own dispatch, which the blocking check ignores.
    const disk = failIntentWrites({ allowFirst: true });
    const handoffFailure = await placeWithUnknownReconcile(exchangeAdapterFixture(unreconcilableAdapter), PRODUCT, accepted, {
      ...scope('dca_buy'),
      onAccepted: () => { throw new Error('disk full'); },
    });
    assert.equal(handoffFailure.pending, true);

    let submitted = 0;
    disk.heal();
    const retry = await placeWithUnknownReconcile(exchangeAdapterFixture(unreconcilableAdapter), PRODUCT, async () => {
      submitted++;
      return placed('must-not-happen');
    }, scope('take_profit', 'sell'));

    assert.equal(submitted, 0, 'the accepted order is not placed a second time');
    assert.equal(retry.pending, true);
    assert.ok(retry.blockedByIntentId);
  });

  it('hands off a reconciled adoption the same way', async () => {
    const handedOff = [];
    const adapter = {
      name: EXCHANGE,
      findOrderByClientOrderId: async () => ({ orderId: 'adopted-1', status: 'OPEN' }),
    };
    const result = await placeWithUnknownReconcile(exchangeAdapterFixture(adapter), PRODUCT, async () => { throw unknownError('coid-9'); }, {
      ...scope('dca_buy'),
      retryDelaysMs: [],
      onAccepted: (placement) => { handedOff.push(placement.orderId); },
    });

    assert.equal(result.success, true);
    assert.ok('reconciled' in result);
    assert.equal(result.reconciled, true);
    assert.deepEqual(handedOff, ['adopted-1']);
    assert.deepEqual(readIntents(), []);
  });

  it('does not hand off a clean rejection', async () => {
    let called = false;
    const result = await placeWithUnknownReconcile(exchangeAdapterFixture(unreconcilableAdapter), PRODUCT, async () => ({ ...placed(''), success: false, status: 'FAILED', errorMessage: 'INSUFFICIENT_FUND' }), {
      ...scope('dca_buy'),
      onAccepted: () => { called = true; },
    });
    assert.equal(result.success, false);
    assert.equal(called, false);
    assert.deepEqual(readIntents(), []);
  });
});

describe('placeWithUnknownReconcile — a failed unresolved-write still holds the intent in-process (issue #2096)', () => {
  it('returns a pending result instead of throwing, and keeps refusing later placements in this process', async () => {
    // Call 1 is the pre-dispatch intent record. Every later write (the
    // markPlacementIntentUnresolvedAsync update) simulates ENOSPC until the disk
    // recovers; mock.restoreAll() would also drop the fund-path mock, so the
    // failure is toggled rather than unmocked.
    const disk = failIntentWrites({ allowFirst: true });

    let submitted = 0;
    const result = await placeWithUnknownReconcile(exchangeAdapterFixture(unreconcilableAdapter), PRODUCT, async () => {
      submitted++;
      throw unknownError('coid-2096');
    }, scope());

    assert.equal(result.success, false);
    assert.equal(result.pending, true, 'an ambiguous outcome must not be reported as a plain failure');
    assert.ok('clientOrderId' in result);
    assert.equal(result.clientOrderId, 'coid-2096');

    const blocking = placementIntents.getBlockingPlacementIntents(EXCHANGE, PAIR);
    assert.equal(blocking.length, 1, 'the intent blocks this process even though its disk row could not be updated');

    disk.heal();
    const retry = await placeWithUnknownReconcile(exchangeAdapterFixture(unreconcilableAdapter), PRODUCT, async () => {
      submitted++;
      return placed('must-not-happen');
    }, scope('take_profit', 'sell'));

    assert.equal(submitted, 1, 'no replacement may be submitted while the unresolved intent is held');
    assert.equal(retry.pending, true);
    assert.ok(retry.blockedByIntentId);
  });
});
