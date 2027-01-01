// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  fetchOrdersByIds,
  markIncomplete,
  DEFAULT_BATCH_ORDER_LOOKUP_CONCURRENCY,
} = require('../src/adapters/base-adapter');

const makeOrder = (orderId, overrides = {}) => ({
  orderId,
  productId: 'BTC-USDC',
  side: 'BUY',
  status: 'OPEN',
  filledSize: 0,
  filledValue: 0,
  averageFilledPrice: 0,
  completionPercentage: 0,
  totalFees: 0,
  createdTime: '2026-01-01T00:00:00Z',
  ...overrides,
});

describe('fetchOrdersByIds', () => {
  it('uses adapter.getOrders for multi-ID lookups and skips getOrder on full batch hit', async () => {
    /** @type {string[][]} */
    const batchCalls = [];
    /** @type {string[]} */
    const pointCalls = [];
    const warnings = [];
    const adapter = {
      tag: 'instrumented-coinbase',
      async getOrders(ids) {
        assert.equal(this.tag, 'instrumented-coinbase', 'preserves adapter receiver');
        batchCalls.push([...ids]);
        return ids.map((id) => makeOrder(id, { status: 'FILLED', filledSize: 0.01 }));
      },
      async getOrder(id) {
        pointCalls.push(id);
        return makeOrder(id);
      },
    };

    const outcomes = await fetchOrdersByIds(adapter, ['ord-1', 'ord-2', 'ord-3'], {
      onWarn: (msg, meta) => warnings.push({ msg, meta }),
    });

    assert.deepEqual(batchCalls, [['ord-1', 'ord-2', 'ord-3']]);
    assert.deepEqual(pointCalls, []);
    assert.deepEqual(warnings, []);
    assert.equal(outcomes.size, 3);
    for (const id of ['ord-1', 'ord-2', 'ord-3']) {
      const outcome = outcomes.get(id);
      assert.equal(outcome?.status, 'fulfilled');
      assert.equal(outcome?.status === 'fulfilled' && outcome.value.orderId, id);
      assert.equal(outcome?.status === 'fulfilled' && outcome.value.status, 'FILLED');
    }
  });

  it('falls back to getOrder only for missing IDs on partial batch hits and preserves per-order rejections', async () => {
    const notFoundErr = Object.assign(new Error('Order not found'), { status: 404 });
    /** @type {string[]} */
    const pointCalls = [];
    const adapter = {
      async getOrders(ids) {
        assert.deepEqual(ids, ['ord-1', 'ord-2', 'ord-3', 'ord-4']);
        return [
          makeOrder('ord-1', { status: 'OPEN' }),
          makeOrder('extra-unrequested', { status: 'FILLED' }),
          { status: 'OPEN' }, // malformed: missing orderId
          makeOrder('ord-3', { status: 'FILLED', filledSize: 0.5 }),
        ];
      },
      async getOrder(id) {
        pointCalls.push(id);
        if (id === 'ord-4') throw notFoundErr;
        return makeOrder(id, { status: 'CANCELLED', filledSize: 0.1 });
      },
    };

    const outcomes = await fetchOrdersByIds(adapter, ['ord-1', 'ord-2', 'ord-3', 'ord-4']);

    assert.deepEqual(pointCalls, ['ord-2', 'ord-4']);
    assert.equal(outcomes.size, 4);
    assert.equal(outcomes.has('extra-unrequested'), false);
    assert.equal(outcomes.get('ord-1')?.status, 'fulfilled');
    const ord2 = outcomes.get('ord-2');
    assert.equal(ord2?.status, 'fulfilled');
    assert.equal(ord2?.status === 'fulfilled' && ord2.value.status, 'CANCELLED');
    assert.equal(outcomes.get('ord-3')?.status, 'fulfilled');
    const ord4 = outcomes.get('ord-4');
    assert.equal(ord4?.status, 'rejected');
    assert.equal(ord4?.status === 'rejected' && ord4.reason, notFoundErr);
  });

  it('warns on incomplete batch flag, keeps returned items, and falls back for missing IDs', async () => {
    const warnings = [];
    /** @type {string[]} */
    const pointCalls = [];
    const adapter = {
      async getOrders() {
        return markIncomplete([makeOrder('ord-1', { status: 'OPEN' })], 'page_budget');
      },
      async getOrder(id) {
        pointCalls.push(id);
        return makeOrder(id, { status: 'FILLED', filledSize: 0.25 });
      },
    };

    const outcomes = await fetchOrdersByIds(adapter, ['ord-1', 'ord-2', 'ord-3'], {
      context: 'test incomplete',
      onWarn: (msg, meta) => warnings.push({ msg, meta }),
    });

    assert.equal(warnings.length, 1);
    assert.match(warnings[0].msg, /incomplete batch during test incomplete/);
    assert.equal(warnings[0].meta.reason, 'page_budget');
    assert.deepEqual(pointCalls, ['ord-2', 'ord-3']);
    assert.equal(outcomes.get('ord-1')?.status, 'fulfilled');
    assert.equal(outcomes.get('ord-2')?.status, 'fulfilled');
    assert.equal(outcomes.get('ord-3')?.status, 'fulfilled');
  });

  it('warns and falls back to getOrder for all IDs when getOrders throws or returns non-array', async () => {
    for (const mode of ['throw', 'non-array']) {
      const warnings = [];
      /** @type {string[]} */
      const pointCalls = [];
      const adapter = {
        async getOrders() {
          if (mode === 'throw') throw new Error('503 Service Unavailable');
          return /** @type {any} */ ({ unexpected: true });
        },
        async getOrder(id) {
          pointCalls.push(id);
          return makeOrder(id, { status: 'OPEN' });
        },
      };

      const outcomes = await fetchOrdersByIds(adapter, ['ord-1', 'ord-2'], {
        context: mode,
        onWarn: (msg, meta) => warnings.push({ msg, meta }),
      });

      assert.equal(warnings.length, 1, `should warn on ${mode}`);
      assert.deepEqual(pointCalls, ['ord-1', 'ord-2']);
      assert.equal(outcomes.size, 2);
      assert.equal(outcomes.get('ord-1')?.status, 'fulfilled');
      assert.equal(outcomes.get('ord-2')?.status, 'fulfilled');
    }
  });

  it('passes through directly to getOrder when only one unique ID is requested', async () => {
    let batchCalled = false;
    /** @type {string[]} */
    const pointCalls = [];
    const adapter = {
      async getOrders() {
        batchCalled = true;
        return [];
      },
      async getOrder(id) {
        pointCalls.push(id);
        return makeOrder(id, { status: 'FILLED' });
      },
    };

    const outcomes = await fetchOrdersByIds(adapter, ['only-one', 'only-one', '', '   ', null, undefined]);

    assert.equal(batchCalled, false);
    assert.deepEqual(pointCalls, ['only-one']);
    assert.equal(outcomes.size, 1);
    assert.equal(outcomes.get('only-one')?.status, 'fulfilled');
  });

  it('deduplicates repeated IDs and ignores empty/whitespace/nullish IDs', async () => {
    /** @type {string[][]} */
    const batchCalls = [];
    const adapter = {
      async getOrders(ids) {
        batchCalls.push([...ids]);
        return ids.map((id) => makeOrder(id));
      },
      async getOrder(id) {
        return makeOrder(id);
      },
    };

    const empty = await fetchOrdersByIds(adapter, ['', '  ', null, undefined]);
    assert.equal(empty.size, 0);
    assert.equal(batchCalls.length, 0);

    const outcomes = await fetchOrdersByIds(adapter, ['a', '', 'b', 'a', '  ', null, 'b', 'c']);
    assert.deepEqual(batchCalls, [['a', 'b', 'c']]);
    assert.equal(outcomes.size, 3);
  });

  it('enforces bounded concurrency cap on fallback getOrder calls and clamps invalid concurrency', async () => {
    const ids = Array.from({ length: 20 }, (_, i) => `ord-${i}`);

    // Default concurrency (8)
    let inFlight = 0;
    let peak = 0;
    const defaultAdapter = {
      async getOrder(id) {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight--;
        return makeOrder(id);
      },
    };
    const defaultOutcomes = await fetchOrdersByIds(defaultAdapter, ids);
    assert.equal(defaultOutcomes.size, 20);
    assert.equal(peak, DEFAULT_BATCH_ORDER_LOOKUP_CONCURRENCY);

    // Custom concurrency (3)
    inFlight = 0;
    peak = 0;
    const customOutcomes = await fetchOrdersByIds(defaultAdapter, ids.slice(0, 10), { concurrency: 3 });
    assert.equal(customOutcomes.size, 10);
    assert.equal(peak, 3);

    // Invalid concurrency values clamp to 1
    for (const invalid of [0, -2, Number.NaN, Number.POSITIVE_INFINITY, 0.5]) {
      inFlight = 0;
      peak = 0;
      const res = await fetchOrdersByIds(defaultAdapter, ['x', 'y', 'z'], { concurrency: invalid });
      assert.equal(res.size, 3);
      assert.equal(peak, 1, `concurrency=${String(invalid)} should clamp to 1`);
    }
  });

  it('honors AbortSignal before batch call, after batch call, and before each fallback item', async () => {
    // 1. Pre-aborted signal makes zero calls
    const preAborted = new AbortController();
    preAborted.abort();
    let batchCalls = 0;
    let pointCalls = 0;
    const adapter = {
      async getOrders(ids) {
        batchCalls++;
        return ids.map((id) => makeOrder(id));
      },
      async getOrder(id) {
        pointCalls++;
        return makeOrder(id);
      },
    };
    const res1 = await fetchOrdersByIds(adapter, ['a', 'b'], { signal: preAborted.signal });
    assert.equal(res1.size, 0);
    assert.equal(batchCalls, 0);
    assert.equal(pointCalls, 0);

    // 2. Abort during getOrders prevents fallback getOrder for missing IDs
    const midBatch = new AbortController();
    const res2 = await fetchOrdersByIds(
      {
        async getOrders() {
          midBatch.abort();
          return [makeOrder('a')];
        },
        async getOrder(id) {
          pointCalls++;
          return makeOrder(id);
        },
      },
      ['a', 'b', 'c'],
      { signal: midBatch.signal },
    );
    assert.equal(pointCalls, 0);
    assert.equal(res2.size, 1);
    assert.equal(res2.get('a')?.status, 'fulfilled');

    // 3. Abort mid-fallback stops dispatching remaining items
    const midFallback = new AbortController();
    /** @type {string[]} */
    const fetched = [];
    const res3 = await fetchOrdersByIds(
      {
        async getOrder(id) {
          fetched.push(id);
          if (id === 'ord-1') midFallback.abort();
          await new Promise((r) => setTimeout(r, 5));
          return makeOrder(id);
        },
      },
      ['ord-0', 'ord-1', 'ord-2', 'ord-3', 'ord-4'],
      { concurrency: 2, signal: midFallback.signal },
    );
    assert.deepEqual(fetched, ['ord-0', 'ord-1']);
    assert.equal(res3.size, 2);
    assert.equal(res3.has('ord-2'), false);
  });

  it('falls back to point getOrder for contradictory zero-size execution rows while keeping execution-free cancellations', async () => {
    /** @type {string[]} */
    const pointCalls = [];
    const adapter = {
      async getOrders() {
        return [
          makeOrder('ord-filled-zero', { status: 'FILLED', filledSize: 0, completionPercentage: 100 }),
          makeOrder('ord-cancel-pct', { status: 'CANCELLED', filledSize: 0, completionPercentage: 40 }),
          makeOrder('ord-partial-zero', { status: 'PARTIALLY_FILLED', filledSize: 0, completionPercentage: 0 }),
          makeOrder('ord-cancel-clean', { status: 'CANCELLED', filledSize: 0, completionPercentage: 0 }),
        ];
      },
      async getOrder(id) {
        pointCalls.push(id);
        return makeOrder(id, { status: id === 'ord-filled-zero' ? 'FILLED' : 'CANCELLED', filledSize: 0.001 });
      },
    };

    const outcomes = await fetchOrdersByIds(adapter, [
      'ord-filled-zero',
      'ord-cancel-pct',
      'ord-partial-zero',
      'ord-cancel-clean',
    ]);

    assert.deepEqual(pointCalls, ['ord-filled-zero', 'ord-cancel-pct', 'ord-partial-zero']);
    for (const id of ['ord-filled-zero', 'ord-cancel-pct', 'ord-partial-zero']) {
      const outcome = outcomes.get(id);
      assert.equal(outcome?.status, 'fulfilled');
      assert.equal(outcome?.status === 'fulfilled' && outcome.value.filledSize, 0.001);
    }
    const clean = outcomes.get('ord-cancel-clean');
    assert.equal(clean?.status, 'fulfilled');
    assert.equal(clean?.status === 'fulfilled' && clean.value.filledSize, 0);
  });

  it('supports acceptBatchOrder predicate to fall back on incomplete batch attribution without filtering point results', async () => {
    /** @type {string[]} */
    const pointCalls = [];
    const adapter = {
      async getOrders() {
        return [
          makeOrder('ord-tagged', { clientOrderId: 'foreign-tag' }),
          makeOrder('ord-missing-tag', { clientOrderId: null }),
          makeOrder('ord-blank-tag', { clientOrderId: '   ' }),
        ];
      },
      async getOrder(id) {
        pointCalls.push(id);
        return makeOrder(id, { clientOrderId: id === 'ord-missing-tag' ? 'own-tag' : null });
      },
    };

    const outcomes = await fetchOrdersByIds(
      adapter,
      ['ord-tagged', 'ord-missing-tag', 'ord-blank-tag'],
      {
        acceptBatchOrder: (order) => typeof order?.clientOrderId === 'string' && order.clientOrderId.trim().length > 0,
      },
    );

    assert.deepEqual(pointCalls, ['ord-missing-tag', 'ord-blank-tag']);
    const tagged = outcomes.get('ord-tagged');
    assert.equal(tagged?.status, 'fulfilled');
    assert.equal(tagged?.status === 'fulfilled' && tagged.value.clientOrderId, 'foreign-tag');
    const missing = outcomes.get('ord-missing-tag');
    assert.equal(missing?.status, 'fulfilled');
    assert.equal(missing?.status === 'fulfilled' && missing.value.clientOrderId, 'own-tag');
    const blank = outcomes.get('ord-blank-tag');
    assert.equal(blank?.status, 'fulfilled');
    assert.equal(blank?.status === 'fulfilled' && blank.value.clientOrderId, null);
  });
});
