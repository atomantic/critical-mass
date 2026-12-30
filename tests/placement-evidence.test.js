// @ts-check
// Settling a stuck placement intent from exchange open orders and fill history,
// for intents with no client order id or whose id lookup came back empty.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  findPlacementOnExchange,
  createPlacementEvidenceCache,
  CREATED_BEFORE_INTENT_MS,
  MIN_INTENT_AGE_MS,
  CLIENT_ID_SETTLE_MS,
  ORDER_LOOKUP_CONCURRENCY,
} = require('../src/storage/placement-evidence');

const DISPATCHED_AT = Date.parse('2026-10-20T03:46:30.811Z');
const NOW = DISPATCHED_AT + 12 * 60 * 60_000;
const iso = (offsetMs) => new Date(DISPATCHED_AT + offsetMs).toISOString();

const intent = (extra = {}) => ({
  id: 'intent-1', action: 'entry_bid', side: 'buy', price: 2402.64, size: 0.01329371, createdAt: DISPATCHED_AT, ...extra,
});

const openOrder = (extra = {}) => ({
  orderId: 'open-1', side: 'BUY', price: 2402.64, size: 0.013293, originalSize: 0.013293, filledSize: 0, createdTime: iso(400), ...extra,
});

const fill = (extra = {}) => ({
  tradeId: 't-1', orderId: 'filled-1', side: 'buy', price: 2402.64, size: 0.013293, timestamp: DISPATCHED_AT + 60_000, ...extra,
});

// An unrelated trade at the read boundary shows the history has caught up.
const recentUnrelatedFill = () => fill({ tradeId: 'other-trade', orderId: 'other-order', side: 'sell', timestamp: NOW });

/** Adapter whose open orders, fills and order statuses are fixed. */
const makeAdapter = ({ openOrders = [], fills = [recentUnrelatedFill()], orders = {} } = {}) => {
  const calls = { getOrder: 0 };
  return {
    calls,
    getProductIncrements: async () => ({ baseIncrement: '0.00000001', quoteIncrement: '0.00000001', baseMinSize: '0' }),
    getOpenOrders: async () => openOrders,
    getReconciliationFills: async () => fills,
    getOrder: async (orderId) => {
      calls.getOrder += 1;
      return orders[orderId] ?? { orderId, side: 'BUY', status: 'FILLED', filledSize: 0.013293, completionPercentage: 100, createdTime: iso(400) };
    },
  };
};

const search = (adapter, extra = {}) => findPlacementOnExchange({
  adapter, productId: 'ETHUSD', intent: intent(), isKnownOrder: () => false, isKnownTrade: () => false, now: NOW, clock: () => NOW, ...extra,
});

describe('findPlacementOnExchange', () => {
  it('reports absent when nothing on the exchange could be the placement', async () => {
    assert.deepEqual(await search(makeAdapter()), { verdict: 'absent' });
  });

  it('matches a resting order with the same side, price and rounded size created at dispatch', async () => {
    const result = await search(makeAdapter({ openOrders: [openOrder()], orders: { 'open-1': { orderId: 'open-1', status: 'OPEN', filledSize: 0 } } }));
    assert.equal(result.verdict, 'match');
    assert.equal(result.verdict === 'match' && result.order.orderId, 'open-1');
  });

  it('ignores resting orders that differ in price, size, side or creation time, or that the fund owns', async () => {
    const openOrders = [
      openOrder({ orderId: 'price', price: 2400 }),
      openOrder({ orderId: 'size', originalSize: 0.02 }),
      openOrder({ orderId: 'side', side: 'SELL' }),
      openOrder({ orderId: 'later', createdTime: iso(10 * 60_000) }),
      openOrder({ orderId: 'owned' }),
    ];
    const result = await search(makeAdapter({ openOrders }), { isKnownOrder: (id) => id === 'owned' });
    assert.deepEqual(result, { verdict: 'absent' });
  });

  it('matches an untracked filled order created at dispatch', async () => {
    const result = await search(makeAdapter({ fills: [fill()] }));
    assert.equal(result.verdict, 'match');
    assert.equal(result.verdict === 'match' && result.order.orderId, 'filled-1');
  });

  it('ignores fills already in the ledger, from orders created elsewhen, or outside the limit', async () => {
    const adapter = makeAdapter({
      fills: [
        fill({ tradeId: 'booked', orderId: 'booked-order', timestamp: NOW }),
        fill({ tradeId: 't-old', orderId: 'old-order' }),
        fill({ tradeId: 't-high', orderId: 'above-limit', price: 2410 }),
        fill({ tradeId: 't-big', orderId: 'too-big', size: 0.5 }),
      ],
      orders: { 'old-order': { orderId: 'old-order', side: 'BUY', status: 'FILLED', createdTime: iso(-60 * 60_000) } },
    });
    const result = await search(adapter, { isKnownTrade: (tradeId) => tradeId === 'booked' });
    assert.deepEqual(result, { verdict: 'absent' });
    assert.equal(adapter.calls.getOrder, 1, 'only the plausible fill order is looked up');
  });

  it('ignores a smaller unrelated order that filled at dispatch time', async () => {
    const adapter = makeAdapter({
      fills: [fill({ size: 0.001, timestamp: NOW })],
      orders: { 'filled-1': { orderId: 'filled-1', side: 'BUY', status: 'FILLED', filledSize: 0.001, completionPercentage: 100, createdTime: iso(400) } },
    });
    assert.deepEqual(await search(adapter), { verdict: 'absent' });
  });

  it('matches a partly filled, cancelled order by its derived requested size', async () => {
    const adapter = makeAdapter({
      fills: [fill({ size: 0.0066465 })],
      orders: { 'filled-1': { orderId: 'filled-1', side: 'BUY', status: 'CANCELLED', filledSize: 0.0066465, completionPercentage: 50, createdTime: iso(400) } },
    });
    const result = await search(adapter);
    assert.equal(result.verdict, 'match');
  });

  it('stays inconclusive when a dispatch-time order reports no size to compare', async () => {
    const adapter = makeAdapter({
      fills: [fill(), recentUnrelatedFill()],
      orders: { 'filled-1': { orderId: 'filled-1', side: 'BUY', status: 'FILLED', filledSize: 0.013293, completionPercentage: 0, createdTime: iso(400) } },
    });
    const result = await search(adapter);
    assert.equal(result.verdict, 'inconclusive');
    assert.match(result.verdict === 'inconclusive' ? result.reason : '', /without a reported size/);
  });

  it('stays inconclusive when the fill history may be incomplete', async () => {
    const fills = Object.defineProperty([recentUnrelatedFill()], 'incomplete', { value: true });
    assert.equal((await search(makeAdapter({ fills }))).verdict, 'inconclusive');
  });

  it('stays inconclusive when more than one untracked order matches', async () => {
    const result = await search(makeAdapter({ openOrders: [openOrder(), openOrder({ orderId: 'open-2' })] }));
    assert.equal(result.verdict, 'inconclusive');
  });

  it('stays inconclusive while the dispatch could still be landing', async () => {
    const result = await search(makeAdapter(), { now: DISPATCHED_AT + MIN_INTENT_AGE_MS - 1 });
    assert.equal(result.verdict, 'inconclusive');
  });

  it('stays inconclusive when the adapter cannot list open orders and fills', async () => {
    const result = await search({ getOrder: async () => null });
    assert.equal(result.verdict, 'inconclusive');
  });

  it('stays inconclusive when the open-order list may be incomplete', async () => {
    const openOrders = Object.defineProperty([], 'incomplete', { value: true });
    assert.equal((await search(makeAdapter({ openOrders }))).verdict, 'inconclusive');
  });

  describe('exchange-rounded placements', () => {
    // A coarse-tick product: the adapter floors 0.1234567 @ 1e-5 to 0.12345
    // (a 5.6e-5 relative move, far past the 1e-6 price tolerance) and
    // 512.6 @ qty tick 1 to 512 (0.12%, past the 0.1% size tolerance).
    const coarse = { baseIncrement: '1', quoteIncrement: '0.00001' };
    const croIntent = intent({ side: 'sell', price: 0.1234567, size: 512.6 });
    const withIncrements = (adapter, details = coarse) => ({ ...adapter, getProductIncrements: async () => details });
    const searchCro = (adapter) => search(adapter, { intent: croIntent });

    it('matches a resting order at the floored price and size', async () => {
      const resting = openOrder({ orderId: 'floored', side: 'SELL', price: 0.12345, size: 512, originalSize: 512 });
      const result = await searchCro(withIncrements(makeAdapter({ openOrders: [resting], orders: { floored: { orderId: 'floored', status: 'OPEN', filledSize: 0 } } })));
      assert.equal(result.verdict, 'match');
      assert.equal(result.verdict === 'match' && result.order.orderId, 'floored');
    });

    it('matches an untracked sell that filled at the floored limit', async () => {
      const fills = [fill({ orderId: 'sold', side: 'sell', price: 0.12345, size: 512 })];
      const orders = { sold: { orderId: 'sold', side: 'SELL', status: 'FILLED', filledSize: 512, completionPercentage: 100, createdTime: iso(400) } };
      const result = await searchCro(withIncrements(makeAdapter({ fills, orders })));
      assert.equal(result.verdict, 'match');
    });

    it('stays inconclusive when the product increments cannot be read', async () => {
      const adapter = { ...makeAdapter(), getProductIncrements: async () => { throw new Error('503'); } };
      assert.equal((await searchCro(adapter)).verdict, 'inconclusive');
    });
  });

  describe('an order that fills between the open-order and fill reads', () => {
    /**
     * A simulated exchange on a stepping clock. The placement rested until just
     * before the first open-order read and is gone from every listing after
     * that. The fill history only shows the fill on a later call.
     */
    const makeRacingExchange = ({ restingOnRead = [], historyLagCalls = 1 } = {}) => {
      let tick = DISPATCHED_AT + 3 * 60 * 60_000;
      const clock = () => tick;
      const calls = /** @type {string[]} */ ([]);
      const filledAt = tick;
      let openReads = 0;
      let fillReads = 0;
      const adapter = {
        getProductIncrements: async () => ({ baseIncrement: '0.00000001', quoteIncrement: '0.00000001', baseMinSize: '0' }),
        getOpenOrders: async () => {
          tick += 1_000;
          calls.push('open');
          openReads += 1;
          return restingOnRead[openReads - 1] ? [openOrder({ orderId: 'raced' })] : [];
        },
        getReconciliationFills: async () => {
          tick += 1_000;
          calls.push('fills');
          fillReads += 1;
          if (fillReads <= historyLagCalls) return [];
          return [fill({ orderId: 'raced', timestamp: filledAt }), { ...recentUnrelatedFill(), timestamp: tick }];
        },
        getOrder: async (orderId) => ({ orderId, side: 'BUY', status: 'FILLED', filledSize: 0.013293, completionPercentage: 100, createdTime: iso(400) }),
      };
      return { adapter, clock, calls };
    };

    it('stays inconclusive while the fill history lags the first open-order read, then matches once the fill appears', async () => {
      const { adapter, clock, calls } = makeRacingExchange();
      const first = await search(adapter, { clock });
      assert.equal(first.verdict, 'inconclusive');
      assert.match(first.verdict === 'inconclusive' ? first.reason : '', /fill history/);

      const second = await search(adapter, { clock });
      assert.equal(second.verdict, 'match');
      assert.equal(second.verdict === 'match' && second.order.orderId, 'raced');
      assert.equal(second.verdict === 'match' && second.resting, false);
      assert.deepEqual(calls, ['open', 'fills', 'open', 'fills']);
    });

    it('stays inconclusive with an empty, stale or undated history even if the scan requested up to the present', async () => {
      for (const timestamps of [[], [NOW - 1], [NaN, Infinity]]) {
        const fills = timestamps.map(timestamp => fill({ side: 'sell', timestamp }));
        Object.defineProperty(fills, 'coveredThrough', { value: NOW });
        assert.equal((await search(makeAdapter({ fills }))).verdict, 'inconclusive');
      }
    });

    it('respects the scan end even when a returned trade reaches the open-order read', async () => {
      const fills = Object.defineProperty([recentUnrelatedFill()], 'coveredThrough', { value: NOW - 1 });
      assert.equal((await search(makeAdapter({ fills }))).verdict, 'inconclusive');
    });

    it('stays inconclusive when the re-read lists a matching order the first listing missed', async () => {
      const { adapter, clock, calls } = makeRacingExchange({ restingOnRead: [false, true], historyLagCalls: 0 });
      // The history call returns the fill too; isolate the re-read by treating it as booked.
      const result = await search(adapter, { clock, isKnownTrade: () => true });
      assert.equal(result.verdict, 'inconclusive');
      assert.match(result.verdict === 'inconclusive' ? result.reason : '', /raced/);
      assert.deepEqual(calls, ['open', 'fills', 'open']);
    });

    it('stays inconclusive when the re-read open-order list may be incomplete', async () => {
      let reads = 0;
      const adapter = {
        ...makeAdapter(),
        getOpenOrders: async () => (++reads === 1 ? [] : Object.defineProperty([], 'incomplete', { value: true })),
      };
      assert.equal((await search(adapter)).verdict, 'inconclusive');
      assert.equal(reads, 2);
    });

    it('reports absent only after a second open-order read that follows the fills', async () => {
      const calls = /** @type {string[]} */ ([]);
      const adapter = {
        ...makeAdapter(),
        getOpenOrders: async () => { calls.push('open'); return []; },
        getReconciliationFills: async () => { calls.push('fills'); return [recentUnrelatedFill()]; },
      };
      assert.deepEqual(await search(adapter), { verdict: 'absent' });
      assert.deepEqual(calls, ['open', 'fills', 'open']);
    });
  });

  describe('a quiet fund whose client-id lookup found nothing (#3051)', () => {
    // No trade anywhere: the fund placed nothing while the intent blocked it.
    const quiet = (extra = {}) => makeAdapter({ fills: [], ...extra });
    const settledAt = DISPATCHED_AT + CLIENT_ID_SETTLE_MS;

    it('reports absent past the settle window from two empty open-order reads and a complete history', async () => {
      let reads = 0;
      const adapter = { ...quiet(), getOpenOrders: async () => { reads += 1; return []; } };
      const result = await search(adapter, { clientIdLookupEmpty: true, now: settledAt });
      assert.deepEqual(result, { verdict: 'absent', settledByClientIdLookup: true });
      assert.equal(reads, 2, 'the absent verdict still needs the agreeing re-read');
    });

    it('still needs a trade dating the history inside the settle window', async () => {
      const result = await search(quiet(), { clientIdLookupEmpty: true, now: settledAt - 1 });
      assert.equal(result.verdict, 'inconclusive');
    });

    it('still needs a trade dating the history without a positive client-id not-found', async () => {
      assert.equal((await search(quiet())).verdict, 'inconclusive');
    });

    it('stays inconclusive when the history is incomplete or its scan ends before the read', async () => {
      const incomplete = Object.defineProperty([], 'incomplete', { value: true });
      const endsEarly = Object.defineProperty([], 'coveredThrough', { value: NOW - 1 });
      for (const fills of [incomplete, endsEarly]) {
        const result = await search(makeAdapter({ fills }), { clientIdLookupEmpty: true });
        assert.equal(result.verdict, 'inconclusive');
      }
    });

    it('stays inconclusive when the re-read lists a matching order', async () => {
      let reads = 0;
      const adapter = { ...quiet(), getOpenOrders: async () => (++reads === 1 ? [] : [openOrder()]) };
      const result = await search(adapter, { clientIdLookupEmpty: true });
      assert.equal(result.verdict, 'inconclusive');
    });

    it('still matches an untracked fill rather than clearing', async () => {
      const result = await search(makeAdapter({ fills: [fill()] }), { clientIdLookupEmpty: true });
      assert.equal(result.verdict, 'match');
    });

    it('does not mark an absent verdict that a recent trade already dated', async () => {
      assert.deepEqual(await search(makeAdapter(), { clientIdLookupEmpty: true }), { verdict: 'absent' });
    });
  });

  it('stays inconclusive rather than looking up an unbounded number of filled orders', async () => {
    const fills = Array.from({ length: 21 }, (_, i) => fill({ tradeId: `t-${i}`, orderId: `o-${i}`, size: 0.0001 }));
    const adapter = makeAdapter({ fills });
    const result = await search(adapter);
    assert.equal(result.verdict, 'inconclusive');
    assert.equal(adapter.calls.getOrder, 0);
  });

  describe('pass-scoped evidenceCache and batched getOrder lookups', () => {
    it('reuses snapshots once per pass across multiple intents in strict read order', async () => {
      const sequence = /** @type {string[]} */ ([]);
      const counts = { increments: 0, openOrders: 0, fills: 0, getOrder: 0 };
      const sharedFills = [
        fill({ tradeId: 'u-1', orderId: 'unrelated-1', size: 0.001, timestamp: DISPATCHED_AT + 60_000 }),
        recentUnrelatedFill(),
      ];
      const adapter = {
        getProductIncrements: async () => {
          counts.increments += 1;
          sequence.push('increments');
          return { baseIncrement: '0.00000001', quoteIncrement: '0.00000001', baseMinSize: '0' };
        },
        getOpenOrders: async () => {
          counts.openOrders += 1;
          sequence.push('open');
          return [];
        },
        getReconciliationFills: async () => {
          counts.fills += 1;
          sequence.push('fills');
          return sharedFills;
        },
        getOrder: async (orderId) => {
          counts.getOrder += 1;
          return { orderId, side: 'BUY', status: 'FILLED', filledSize: 0.001, completionPercentage: 100, createdTime: iso(400) };
        },
      };
      const evidenceCache = createPlacementEvidenceCache({ fillsStartAt: DISPATCHED_AT - CREATED_BEFORE_INTENT_MS });
      const intents = [
        intent({ id: 'i-1', price: 2402.64, createdAt: DISPATCHED_AT }),
        intent({ id: 'i-2', price: 2410.00, createdAt: DISPATCHED_AT + 5_000 }),
        intent({ id: 'i-3', price: 2420.00, createdAt: DISPATCHED_AT + 10_000 }),
      ];

      for (const item of intents) {
        const result = await search(adapter, { intent: item, evidenceCache });
        assert.deepEqual(result, { verdict: 'absent' });
      }

      assert.deepEqual(counts, { increments: 1, openOrders: 2, fills: 1, getOrder: 1 });
      assert.deepEqual(sequence, ['increments', 'open', 'fills', 'open']);
    });

    it('reuses cached OrderDetails on fill match without a duplicate getOrder call, while resting matches still fetch status', async () => {
      const fillAdapter = makeAdapter({ fills: [fill()] });
      const fillMatch = await search(fillAdapter);
      assert.equal(fillMatch.verdict, 'match');
      assert.equal(fillMatch.verdict === 'match' && fillMatch.resting, false);
      assert.equal(fillAdapter.calls.getOrder, 1, 'fill-matched order is not looked up a second time');

      const restingAdapter = makeAdapter({
        openOrders: [openOrder()],
        orders: { 'open-1': { orderId: 'open-1', status: 'OPEN', filledSize: 0 } },
      });
      const restingMatch = await search(restingAdapter);
      assert.equal(restingMatch.verdict, 'match');
      assert.equal(restingMatch.verdict === 'match' && restingMatch.resting, true);
      assert.equal(restingAdapter.calls.getOrder, 1, 'resting match fetches its live order status');
    });

    it('bounds concurrent getOrder lookups to ORDER_LOOKUP_CONCURRENCY', async () => {
      const fills = [
        ...Array.from({ length: 14 }, (_, i) => fill({ tradeId: `t-${i}`, orderId: `o-${i}`, size: 0.0001 })),
        recentUnrelatedFill(),
      ];
      let inFlight = 0;
      let maxInFlight = 0;
      let totalCalls = 0;
      const adapter = {
        ...makeAdapter({ fills }),
        getOrder: async (orderId) => {
          totalCalls += 1;
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise(resolve => setTimeout(resolve, 10));
          inFlight -= 1;
          return { orderId, side: 'BUY', status: 'FILLED', filledSize: 0.0001, completionPercentage: 100, createdTime: iso(400) };
        },
      };

      const result = await search(adapter);
      assert.deepEqual(result, { verdict: 'absent' });
      assert.equal(totalCalls, 14);
      assert.equal(maxInFlight, ORDER_LOOKUP_CONCURRENCY);
    });

    it('filters shared fill history per intent by intent.createdAt - CREATED_BEFORE_INTENT_MS', async () => {
      const olderTime = DISPATCHED_AT;
      const newerTime = DISPATCHED_AT + 10 * 60_000;
      const olderFill = fill({ tradeId: 't-old', orderId: 'ord-old', timestamp: olderTime + 1_000 });
      const newerFill = fill({ tradeId: 't-new', orderId: 'ord-new', timestamp: newerTime + 1_000 });
      const lookedUp = /** @type {string[]} */ ([]);
      const adapter = {
        ...makeAdapter({
          fills: [olderFill, newerFill, recentUnrelatedFill()],
          orders: {
            'ord-old': { orderId: 'ord-old', side: 'BUY', status: 'FILLED', filledSize: 0.013293, completionPercentage: 100, createdTime: new Date(olderTime + 400).toISOString() },
            'ord-new': { orderId: 'ord-new', side: 'BUY', status: 'FILLED', filledSize: 0.013293, completionPercentage: 100, createdTime: new Date(newerTime + 400).toISOString() },
          },
        }),
        getOrder: async (orderId) => {
          lookedUp.push(orderId);
          const created = orderId === 'ord-old' ? olderTime + 400 : newerTime + 400;
          return { orderId, side: 'BUY', status: 'FILLED', filledSize: 0.013293, completionPercentage: 100, createdTime: new Date(created).toISOString() };
        },
      };
      const evidenceCache = createPlacementEvidenceCache({ fillsStartAt: olderTime - CREATED_BEFORE_INTENT_MS });

      // Newer intent runs first: must ignore olderFill because its timestamp is before newerTime - CREATED_BEFORE_INTENT_MS.
      const newerResult = await search(adapter, { intent: intent({ id: 'newer', createdAt: newerTime }), evidenceCache });
      assert.equal(newerResult.verdict, 'match');
      assert.equal(newerResult.verdict === 'match' && newerResult.order.orderId, 'ord-new');
      assert.deepEqual(lookedUp, ['ord-new'], 'older fill outside newer intent window is not looked up');

      // Older intent runs next with the same cache, excluding already-adopted ord-new.
      const olderResult = await search(adapter, {
        intent: intent({ id: 'older', createdAt: olderTime }),
        isKnownOrder: (id) => id === 'ord-new',
        evidenceCache,
      });
      assert.equal(olderResult.verdict, 'match');
      assert.equal(olderResult.verdict === 'match' && olderResult.order.orderId, 'ord-old');
    });

    it('falls back to a per-intent fill scan when a wider shared window is incomplete', async () => {
      const olderTime = DISPATCHED_AT;
      const newerTime = DISPATCHED_AT + 30 * 60_000;
      const fillStartArgs = /** @type {number[]} */ ([]);
      let openReads = 0;
      const adapter = {
        ...makeAdapter(),
        getOpenOrders: async () => { openReads += 1; return []; },
        getReconciliationFills: async (_productId, startAt) => {
          fillStartArgs.push(startAt);
          if (startAt <= olderTime - CREATED_BEFORE_INTENT_MS) {
            return Object.defineProperty([recentUnrelatedFill()], 'incomplete', { value: true });
          }
          return [recentUnrelatedFill()];
        },
      };
      const evidenceCache = createPlacementEvidenceCache({ fillsStartAt: olderTime - CREATED_BEFORE_INTENT_MS });

      const olderResult = await search(adapter, { intent: intent({ id: 'older', createdAt: olderTime }), evidenceCache });
      assert.equal(olderResult.verdict, 'inconclusive');

      const newerResult = await search(adapter, { intent: intent({ id: 'newer', createdAt: newerTime }), evidenceCache });
      assert.deepEqual(newerResult, { verdict: 'absent' });
      assert.deepEqual(fillStartArgs, [olderTime - CREATED_BEFORE_INTENT_MS, newerTime - CREATED_BEFORE_INTENT_MS]);
      assert.equal(openReads, 2, 'first open read shared, second open read taken after the per-intent fills');
    });

    it('makes zero exchange calls when an intent is younger than MIN_INTENT_AGE_MS', async () => {
      let anyCall = 0;
      const adapter = {
        getProductIncrements: async () => { anyCall += 1; return { baseIncrement: '0.00000001', quoteIncrement: '0.00000001' }; },
        getOpenOrders: async () => { anyCall += 1; return []; },
        getReconciliationFills: async () => { anyCall += 1; return []; },
        getOrder: async () => { anyCall += 1; return {}; },
      };
      const evidenceCache = createPlacementEvidenceCache({ fillsStartAt: DISPATCHED_AT - CREATED_BEFORE_INTENT_MS });
      const result = await search(adapter, { now: DISPATCHED_AT + MIN_INTENT_AGE_MS - 1, evidenceCache });
      assert.equal(result.verdict, 'inconclusive');
      assert.equal(anyCall, 0);
    });

    it('re-reads fresh instead of reporting absent when a shared empty snapshot was acquired before a later intent reached MIN_INTENT_AGE_MS', async () => {
      const intent1Time = DISPATCHED_AT;
      const intent2Time = DISPATCHED_AT + 10_000;
      let currentTime = intent1Time + MIN_INTENT_AGE_MS; // intent1 age 120s, intent2 age 110s
      const clock = () => currentTime;
      let openOrderAppeared = false;

      const lateOpen = openOrder({
        orderId: 'late-open',
        price: 2410,
        createdTime: new Date(intent2Time + 400).toISOString(),
      });
      const makeFixtureAdapter = () => ({
        getProductIncrements: async () => ({ baseIncrement: '0.00000001', quoteIncrement: '0.00000001', baseMinSize: '0' }),
        getOpenOrders: async () => (openOrderAppeared ? [lateOpen] : []),
        getReconciliationFills: async () => [fill({ tradeId: 'recent', orderId: 'other', side: 'sell', timestamp: currentTime })],
        getOrder: async (orderId) => ({ orderId, side: 'BUY', status: 'OPEN', filledSize: 0, createdTime: lateOpen.createdTime }),
      });

      const sharedAdapter = makeFixtureAdapter();
      const evidenceCache = createPlacementEvidenceCache({ fillsStartAt: intent1Time - CREATED_BEFORE_INTENT_MS });

      // Intent 1 populates the shared empty snapshot while Intent 2 is age 110s.
      const firstResult = await search(sharedAdapter, {
        intent: intent({ id: 'i-1', createdAt: intent1Time }),
        now: currentTime,
        clock,
        evidenceCache,
      });
      assert.deepEqual(firstResult, { verdict: 'absent' });

      // 20s later: Intent 2 is now age 130s and its OPEN order has landed.
      currentTime += 20_000;
      openOrderAppeared = true;

      const intent2 = intent({ id: 'i-2', price: 2410, createdAt: intent2Time });
      const sharedResult = await search(sharedAdapter, { intent: intent2, now: currentTime, clock, evidenceCache });
      const uncachedResult = await search(makeFixtureAdapter(), { intent: intent2, now: currentTime, clock });

      assert.equal(uncachedResult.verdict, 'match');
      assert.equal(sharedResult.verdict, 'match');
      assert.equal(sharedResult.verdict === 'match' && sharedResult.order.orderId, 'late-open');
      assert.equal(sharedResult.verdict === 'match' && sharedResult.order.status, 'OPEN');
      assert.equal(sharedResult.verdict === 'match' && sharedResult.resting, true);
    });

    it('re-reads fresh when a shared empty snapshot predates a later intent crossing CLIENT_ID_SETTLE_MS', async () => {
      const intent1Time = DISPATCHED_AT;
      const intent2Time = DISPATCHED_AT + 20_000;
      let currentTime = intent1Time + CLIENT_ID_SETTLE_MS + 10_000; // intent2 is 10s inside settle window
      const clock = () => currentTime;
      let openOrderAppeared = false;

      const lateOpen = openOrder({
        orderId: 'late-settled-open',
        price: 2410,
        createdTime: new Date(intent2Time + 400).toISOString(),
      });
      const adapter = {
        getProductIncrements: async () => ({ baseIncrement: '0.00000001', quoteIncrement: '0.00000001', baseMinSize: '0' }),
        getOpenOrders: async () => (openOrderAppeared ? [lateOpen] : []),
        getReconciliationFills: async () => [],
        getOrder: async (orderId) => ({ orderId, side: 'BUY', status: 'OPEN', filledSize: 0, createdTime: lateOpen.createdTime }),
      };
      const evidenceCache = createPlacementEvidenceCache({ fillsStartAt: intent1Time - CREATED_BEFORE_INTENT_MS });

      const firstResult = await search(adapter, {
        intent: intent({ id: 'i-1', createdAt: intent1Time }),
        clientIdLookupEmpty: true,
        now: currentTime,
        clock,
        evidenceCache,
      });
      assert.deepEqual(firstResult, { verdict: 'absent', settledByClientIdLookup: true });

      // Advance past intent2's settle window and land its OPEN order.
      currentTime += 20_000;
      openOrderAppeared = true;

      const secondResult = await search(adapter, {
        intent: intent({ id: 'i-2', price: 2410, createdAt: intent2Time }),
        clientIdLookupEmpty: true,
        now: currentTime,
        clock,
        evidenceCache,
      });
      assert.equal(secondResult.verdict, 'match');
      assert.equal(secondResult.verdict === 'match' && secondResult.order.orderId, 'late-settled-open');
    });

    it('preserves fills with missing or nonfinite timestamps in shared history so order.createdTime still matches', async () => {
      const olderTime = DISPATCHED_AT;
      const newerTime = DISPATCHED_AT + 10 * 60_000;
      for (const badTimestamp of [undefined, NaN]) {
        const undatedFill = fill({ tradeId: 't-undated', orderId: 'undated-filled', timestamp: badTimestamp });
        const adapter = makeAdapter({
          fills: [undatedFill, recentUnrelatedFill()],
          orders: {
            'undated-filled': {
              orderId: 'undated-filled',
              side: 'BUY',
              status: 'FILLED',
              filledSize: 0.013293,
              completionPercentage: 100,
              createdTime: new Date(newerTime + 400).toISOString(),
            },
          },
        });
        const evidenceCache = createPlacementEvidenceCache({ fillsStartAt: olderTime - CREATED_BEFORE_INTENT_MS });
        const newerIntent = intent({ id: 'newer', createdAt: newerTime });

        const sharedResult = await search(adapter, { intent: newerIntent, evidenceCache });
        const uncachedResult = await search(adapter, { intent: newerIntent });

        assert.equal(uncachedResult.verdict, 'match');
        assert.equal(sharedResult.verdict, 'match');
        assert.equal(sharedResult.verdict === 'match' && sharedResult.order.orderId, 'undated-filled');
        assert.equal(sharedResult.verdict === 'match' && sharedResult.order.status, 'FILLED');
      }
    });
  });
});
