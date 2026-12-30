// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { mapWithConcurrency, mapWithConcurrencySettled } = require('../src/concurrency');

/**
 * Create a manually controlled deferred promise for deterministic concurrency tests.
 * @template T
 * @returns {{ promise: Promise<T>, resolve: (value: T) => void, reject: (reason?: any) => void }}
 */
const createDeferred = () => {
  /** @type {(value: T) => void} */
  let resolve = () => {};
  /** @type {(reason?: any) => void} */
  let reject = () => {};
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const flushMicrotasks = async () => {
  await new Promise((resolve) => setImmediate(resolve));
};

describe('mapWithConcurrency', () => {
  it('returns an empty array for empty input without invoking fn', async () => {
    let calls = 0;
    const out = await mapWithConcurrency([], 4, async () => {
      calls++;
      return 1;
    });
    assert.deepEqual(out, []);
    assert.equal(calls, 0);
  });

  it('preserves input order even when later items resolve before earlier items', async () => {
    /** @type {Array<ReturnType<typeof createDeferred<string>>>} */
    const gates = [createDeferred(), createDeferred(), createDeferred()];
    const seenIndices = [];

    const run = mapWithConcurrency(['a', 'b', 'c'], 3, async (item, index) => {
      seenIndices.push(index);
      return gates[index].promise;
    });

    await flushMicrotasks();
    assert.deepEqual(seenIndices, [0, 1, 2]);

    gates[2].resolve('third');
    gates[0].resolve('first');
    gates[1].resolve('second');

    assert.deepEqual(await run, ['first', 'second', 'third']);
  });

  it('enforces the concurrency ceiling and clamps values below 1 or NaN to 1', async () => {
    for (const badConcurrency of [0, -3, NaN]) {
      let inFlight = 0;
      let maxInFlight = 0;
      const result = await mapWithConcurrency([1, 2, 3], badConcurrency, async (n) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await flushMicrotasks();
        inFlight--;
        return n * 10;
      });
      assert.equal(maxInFlight, 1);
      assert.deepEqual(result, [10, 20, 30]);
    }

    let inFlight = 0;
    let maxInFlight = 0;
    const result = await mapWithConcurrency([1, 2, 3, 4, 5], 2, async (n) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await flushMicrotasks();
      inFlight--;
      return n * 2;
    });
    assert.equal(maxInFlight, 2);
    assert.deepEqual(result, [2, 4, 6, 8, 10]);
  });

  it('stops scheduling new work on error, drains in-flight workers, and rethrows firstError', async () => {
    const firstErr = new Error('boom-first');
    const secondErr = new Error('boom-second');
    /** @type {Array<ReturnType<typeof createDeferred<string>>>} */
    const gates = [createDeferred(), createDeferred(), createDeferred(), createDeferred()];
    const started = [];
    let worker1Settled = false;

    const run = mapWithConcurrency(['a', 'b', 'c', 'd'], 2, async (item, index) => {
      started.push(item);
      try {
        return await gates[index].promise;
      } finally {
        if (index === 1) worker1Settled = true;
      }
    });

    await flushMicrotasks();
    assert.deepEqual(started, ['a', 'b']);

    // Worker 0 fails first; worker 1 is still in-flight.
    gates[0].reject(firstErr);
    await flushMicrotasks();

    // No new item ('c' or 'd') should have started, and run must still wait for worker 1.
    assert.deepEqual(started, ['a', 'b']);
    let settledEarly = false;
    run.then(() => { settledEarly = true; }, () => { settledEarly = true; });
    await flushMicrotasks();
    assert.equal(settledEarly, false);

    // Worker 1 now fails with a second error; run should drain and rethrow firstErr.
    gates[1].reject(secondErr);
    await assert.rejects(run, (err) => err === firstErr);
    assert.equal(worker1Settled, true);
    assert.deepEqual(started, ['a', 'b']);
  });
});

describe('mapWithConcurrencySettled', () => {
  it('returns empty settled metadata for empty input', async () => {
    const out = await mapWithConcurrencySettled([], 3, async (x) => x, () => false);
    assert.deepEqual(out, {
      results: [],
      hasError: false,
      firstError: undefined,
      stoppedInactive: false,
    });
  });

  it('records fulfilled, rejected, and skipped items in input order during error draining', async () => {
    const err = new Error('fail-item-0');
    /** @type {Array<ReturnType<typeof createDeferred<string>>>} */
    const gates = [createDeferred(), createDeferred()];
    const started = [];

    const run = mapWithConcurrencySettled(['x', 'y', 'z'], 2, async (item, index) => {
      started.push(item);
      return gates[index].promise;
    });

    await flushMicrotasks();
    assert.deepEqual(started, ['x', 'y']);

    gates[0].reject(err);
    await flushMicrotasks();
    gates[1].resolve('y-ok');

    const settled = await run;
    assert.equal(settled.hasError, true);
    assert.equal(settled.firstError, err);
    assert.equal(settled.stoppedInactive, false);
    assert.deepEqual(settled.results, [
      { status: 'rejected', item: 'x', reason: err },
      { status: 'fulfilled', item: 'y', value: 'y-ok' },
      { status: 'skipped', item: 'z' },
    ]);
  });

  it('stops scheduling new items when shouldContinue returns false and drains active workers', async () => {
    let active = true;
    /** @type {Array<ReturnType<typeof createDeferred<string>>>} */
    const gates = [createDeferred(), createDeferred(), createDeferred(), createDeferred()];
    const started = [];

    const run = mapWithConcurrencySettled(
      ['a', 'b', 'c', 'd'],
      2,
      async (item, index) => {
        started.push(item);
        return gates[index].promise;
      },
      () => active
    );

    await flushMicrotasks();
    assert.deepEqual(started, ['a', 'b']);

    // Flip inactive before worker 0 completes so neither worker schedules 'c' or 'd'.
    active = false;
    gates[0].resolve('a-done');
    await flushMicrotasks();

    assert.deepEqual(started, ['a', 'b']);
    let finishedEarly = false;
    run.then(() => { finishedEarly = true; });
    await flushMicrotasks();
    assert.equal(finishedEarly, false);

    gates[1].resolve('b-done');
    const settled = await run;

    assert.equal(settled.hasError, false);
    assert.equal(settled.firstError, undefined);
    assert.equal(settled.stoppedInactive, true);
    assert.deepEqual(settled.results, [
      { status: 'fulfilled', item: 'a', value: 'a-done' },
      { status: 'fulfilled', item: 'b', value: 'b-done' },
      { status: 'skipped', item: 'c' },
      { status: 'skipped', item: 'd' },
    ]);
  });

  it('marks all items skipped when shouldContinue returns false immediately', async () => {
    let calls = 0;
    const settled = await mapWithConcurrencySettled(
      ['a', 'b'],
      2,
      async (item) => {
        calls++;
        return item;
      },
      () => false
    );

    assert.equal(calls, 0);
    assert.equal(settled.hasError, false);
    assert.equal(settled.firstError, undefined);
    assert.equal(settled.stoppedInactive, true);
    assert.deepEqual(settled.results, [
      { status: 'skipped', item: 'a' },
      { status: 'skipped', item: 'b' },
    ]);
  });
});
