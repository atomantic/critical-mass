// @ts-check
const { fetchFixture, parseFixtureJson } = require('./helpers/fetch-fixture');
const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const { useVirtualClock } = require('./virtual-clock');
const { createCoinbaseAdapter } = require('../src/adapters/coinbase/api');

// ---------------------------------------------------------------------------
// Test harness
//
// The adapter signs a JWT with an EC private key before calling fetch, so the
// test writes a freshly-generated prime256v1 key to a temp keys file and mocks
// global.fetch. Unlike the fills harness, this one can also simulate a network
// error (fetch throws) to exercise the retry/idempotency gate (issue #199).
// ---------------------------------------------------------------------------

let keysPath;
let originalFetch;

/**
 * Mock global.fetch. `handler(url, calls)` returns a response body (wrapped as
 * ok:200), or may throw to simulate a network failure.
 * @param {(url: URL, calls: URL[]) => any} handler
 * @returns {{calls: URL[]}}
 */
const installFetchMock = (handler) => {
  const calls = [];
  global.fetch = fetchFixture(async (url) => {
    const parsed = new URL(url);
    calls.push(parsed);
    const body = handler(parsed, calls); // may throw
    return { ok: true, status: 200, statusText: 'OK', json: async () => body };
  });
  return { calls };
};

const networkError = (msg = 'socket disconnected', code = 'ECONNRESET') =>
  Object.assign(new Error(msg), { code });

// Lets any already-queued microtasks (e.g. a stubbed getProductIncrements()
// resolving) drain before advancing mock timers — `mock.timers.tick()` is
// synchronous and does not itself flush the microtask queue, so a request
// path with an extra `await` before it reaches `setTimeout` (placeLimitBuy/
// placeLimitSell first await getProductIncrements) needs this or the abort
// timer for that attempt may not be registered yet when tick() runs.
const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

/**
 * Mock global.fetch with a response whose body-read (`.json()`) never settles
 * on its own — it hangs until the request's AbortSignal fires, mirroring a
 * real stalled/reset connection during body consumption. Real Node fetch
 * aborts an in-flight body read when its signal fires (used by the Gemini and
 * Crypto.com adapters' body reads, which the fix mirrors — issue #428); this
 * mock reproduces exactly that observable behavior without a live socket.
 * `signal.aborted` is checked synchronously so it also settles correctly if
 * the timer already fired before `.json()` is even called.
 * @param {{ok?: boolean, status?: number, statusText?: string}} [shape]
 * @returns {{calls: URL[]}}
 */
const installStallingBodyFetchMock = (shape = {}) => {
  const calls = [];
  global.fetch = fetchFixture(async (url, options) => {
    calls.push(new URL(url));
    const signal = options.signal;
    const stall = () => new Promise((_resolve, reject) => {
      const onAbort = () => reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });
    return {
      ok: shape.ok !== false,
      status: shape.status || 200,
      statusText: shape.statusText || 'OK',
      json: stall,
    };
  });
  return { calls };
};

beforeEach(() => {
  const { privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  keysPath = path.join(os.tmpdir(), `coinbase-test-keys-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(keysPath, JSON.stringify({ name: 'organizations/test/apiKeys/test-key', privateKey }));
  originalFetch = global.fetch;
});

afterEach(() => {
  global.fetch = originalFetch;
  if (keysPath && fs.existsSync(keysPath)) fs.unlinkSync(keysPath);
});

it('retains a Coinbase placement rejection code when its message is missing or blank', async (t) => {
  const clock = useVirtualClock(t);
  const adapter = createCoinbaseAdapter(keysPath);
  adapter.getProductIncrements = async () => ({
    baseIncrement: '0.001', quoteIncrement: '0.01', baseMinSize: '0.001',
  });
  adapter.getCurrentPrice = async () => 100;

  const code = 'INVALID_LIMIT_PRICE_POST_ONLY';
  for (const rejection of [
    { error_response: { error: code } },
    { error_response: { error: code, message: '' } },
    { error_response: { error: code, message: ' ' } },
    { failure_response: { error: code } },
  ]) {
    const { calls } = installFetchMock(() => ({ success: false, ...rejection }));
    const result = await clock.run(adapter.placeLimitBuy('BTC-USDC', 0.01, 100));
    assert.equal(result.success, false);
    assert.equal(result.errorMessage, code);
    assert.equal(calls.length, 1);
  }
});

it('sends the supplied limit-buy client order id and generates one when omitted', async () => {
  const adapter = createCoinbaseAdapter(keysPath);
  adapter.getProductIncrements = async () => ({ baseIncrement: '0.001', quoteIncrement: '0.01', baseMinSize: '0.001' });
  const sentIds = [];
  global.fetch = fetchFixture(async (url, options) => {
    assert.equal(new URL(url).pathname, '/api/v3/brokerage/orders');
    sentIds.push(parseFixtureJson(options.body).client_order_id);
    return { ok: true, status: 200, json: async () => ({ success: true, order_id: 'buy-1' }) };
  });

  const suppliedId = '4a9948a3-ed57-4aa3-be38-f15fd5dd4266';
  const supplied = await adapter.placeLimitBuy('BTC-USDC', 1, 100, { clientOrderId: suppliedId });
  const generated = await adapter.placeLimitBuy('BTC-USDC', 1, 100);

  assert.equal(supplied.success, true);
  assert.equal(generated.success, true);
  assert.equal(supplied.clientOrderId, suppliedId);
  assert.match(generated.clientOrderId, /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/);
  assert.notEqual(generated.clientOrderId, suppliedId);
  assert.deepEqual(sentIds, [suppliedId, generated.clientOrderId]);
});

it('sends a limit buy as post-only unless the caller turns that off', async () => {
  const adapter = createCoinbaseAdapter(keysPath);
  adapter.getProductIncrements = async () => ({ baseIncrement: '0.001', quoteIncrement: '0.01', baseMinSize: '0.001' });
  const sent = [];
  global.fetch = fetchFixture(async (_url, options) => {
    sent.push(parseFixtureJson(options.body).order_configuration.limit_limit_gtc);
    return { ok: true, status: 200, json: async () => ({ success: true, order_id: 'buy-1' }) };
  });

  await adapter.placeLimitBuy('BTC-USDC', 1, 100);
  await adapter.placeLimitBuy('BTC-USDC', 1, 100, { postOnly: false });

  assert.deepEqual(sent.map(order => order.post_only), [true, false]);
});

// ---------------------------------------------------------------------------
// #199 — order-placement POSTs are not blind-retried on a network error
// ---------------------------------------------------------------------------

describe('coinbase order-placement network-error handling (issue #199)', () => {
  it('does NOT retry a limit-buy POST on a network error (status:unknown)', async () => {
    const adapter = createCoinbaseAdapter(keysPath);
    // Stub product details so placeLimitBuy reaches the order POST.
    adapter.getProductIncrements = async () => ({
      baseIncrement: '0.00000001',
      quoteIncrement: '0.01',
      baseMinSize: '0.00001',
    });
    adapter.getCurrentPrice = async () => 50000;
    let orderPosts = 0;
    global.fetch = async (url) => {
      const parsed = new URL(url);
      if (parsed.pathname === '/api/v3/brokerage/orders') {
        orderPosts++;
        throw networkError('ETIMEDOUT', 'ETIMEDOUT');
      }
      throw new Error(`unexpected endpoint ${parsed.pathname}`);
    };

    await assert.rejects(
      () => adapter.placeLimitBuy('BTC-USDC', 0.001, 50000, { clientOrderId: 'caller-id-1058' }),
      // The caller-supplied id is the one sent and the one to reconcile by (issue #1058).
      { status: 'unknown', unknownOutcome: true, clientOrderId: 'caller-id-1058' }
    );
    assert.equal(orderPosts, 1, 'order POST must be attempted exactly once');
  });

  it('a non-order POST (batch_cancel) is not retried and reports a plain network error', async () => {
    const adapter = createCoinbaseAdapter(keysPath);
    const { calls } = installFetchMock(() => { throw networkError(); });

    await assert.rejects(
      () => adapter.cancelOrder('ORDER-1'),
      (err) => err instanceof Error && 'status' in err && err.status === 'network' && ('unknownOutcome' in err ? err.unknownOutcome : undefined) === undefined
    );
    assert.equal(calls.length, 1, 'cancel POST must not be blind-retried');
  });

  it('still retries an idempotent GET on a transient network error', async (t) => {
    const clock = useVirtualClock(t); // GET retry backoff runs on virtual time
    const adapter = createCoinbaseAdapter(keysPath);
    let attempts = 0;
    global.fetch = fetchFixture(async (url) => {
      attempts++;
      if (attempts === 1) throw networkError();
      return { ok: true, status: 200, statusText: 'OK', json: async () => ({ price: '50000' }) };
    });

    const price = await clock.run(adapter.getCurrentPrice('BTC-USDC'));
    assert.equal(price, 50000);
    assert.equal(attempts, 2, 'GET should retry once and then succeed');
  });
});

// ---------------------------------------------------------------------------
// #428 — the abort deadline stays armed through the body read (not just the
// header phase), so a stalled/reset body on either a 2xx or non-2xx response
// is bounded by the same per-attempt timeout instead of hanging forever.
// ---------------------------------------------------------------------------

describe('coinbase response-body boundary within timeout (issue #428)', () => {
  afterEach(() => {
    mock.timers.reset();
  });

  it('aborts a stalled 2xx placement body read at the per-attempt deadline and surfaces unknownOutcome', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const adapter = createCoinbaseAdapter(keysPath);
    adapter.getProductIncrements = async () => ({ baseIncrement: '0.001', quoteIncrement: '0.01', baseMinSize: '0.001' });
    const { calls } = installStallingBodyFetchMock();

    const pending = assert.rejects(
      () => adapter.placeLimitBuy('BTC-USDC', 1, 100),
      { status: 'unknown', unknownOutcome: true, message: /undecodable response/ }
    );

    await flushMicrotasks();
    mock.timers.tick(30000);
    await pending;

    assert.equal(calls.length, 1, 'order POST must be attempted exactly once even though the body stalled');
  });

  it('aborts a stalled 2xx placement body read on a limit sell and preserves the request client_order_id', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const adapter = createCoinbaseAdapter(keysPath);
    adapter.getProductIncrements = async () => ({
      baseIncrement: '0.00000001',
      quoteIncrement: '0.01',
      baseMinSize: '0.00001',
    });
    adapter.getCurrentPrice = async () => 50000;
    let sentClientOrderId = null;
    global.fetch = fetchFixture(async (url, options) => {
      sentClientOrderId = parseFixtureJson(options.body).client_order_id;
      const signal = options.signal;
      return {
        ok: true, status: 200, statusText: 'OK',
        json: () => new Promise((_resolve, reject) => {
          const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          if (signal.aborted) onAbort();
          else signal.addEventListener('abort', onAbort, { once: true });
        }),
      };
    });

    const pending = assert.rejects(
      () => adapter.placeLimitSell('BTC-USDC', 0.001, 50000),
      (err) => err instanceof Error && 'unknownOutcome' in err && 'clientOrderId' in err && err.unknownOutcome === true && err.clientOrderId === sentClientOrderId
    );

    await flushMicrotasks(); // let the stubbed getProductIncrements() resolve first
    mock.timers.tick(30000);
    await pending;
  });

  it('aborts a stalled error-body read on a non-2xx rejection at the same deadline and keeps it a definitive (non-ambiguous) rejection', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const adapter = createCoinbaseAdapter(keysPath);
    adapter.getProductIncrements = async () => ({ baseIncrement: '0.001', quoteIncrement: '0.01', baseMinSize: '0.001' });
    installStallingBodyFetchMock({ ok: false, status: 400, statusText: 'Bad Request' });

    const pending = assert.rejects(
      () => adapter.placeLimitBuy('BTC-USDC', 1, 100),
      (err) => err instanceof Error && 'status' in err && err.status === 400 && ('unknownOutcome' in err ? err.unknownOutcome : undefined) === undefined
    );

    await flushMicrotasks();
    mock.timers.tick(30000);
    await pending;
  });

  it('retries a GET whose success body read stalls, honoring the existing retry ceiling', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const adapter = createCoinbaseAdapter(keysPath);
    let attempts = 0;
    global.fetch = fetchFixture(async (url, options) => {
      attempts++;
      if (attempts === 1) {
        const signal = options.signal;
        return {
          ok: true, status: 200, statusText: 'OK',
          json: () => new Promise((_resolve, reject) => {
            const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            if (signal.aborted) onAbort();
            else signal.addEventListener('abort', onAbort, { once: true });
          }),
        };
      }
      return { ok: true, status: 200, statusText: 'OK', json: async () => ({ price: '50000' }) };
    });

    const pending = (async () => {
      const price = await adapter.getCurrentPrice('BTC-USDC');
      assert.equal(price, 50000);
    })();

    // First tick trips the stalled attempt's abort deadline; the retry loop
    // then schedules its own backoff delay (a separate mocked timer) before
    // the second attempt fires, so drain in small steps rather than one tick.
    for (let elapsed = 0; elapsed < 32000; elapsed += 1000) {
      mock.timers.tick(1000);
      await flushMicrotasks(); // drain the whole abort-to-retry promise chain, not a fixed hop count
    }
    await pending;

    assert.equal(attempts, 2, 'a stalled GET body read must retry exactly once before succeeding');
  });

  it('does not blind-retry a stalled placement POST body read into a second order (single attempt)', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const adapter = createCoinbaseAdapter(keysPath);
    adapter.getProductIncrements = async () => ({
      baseIncrement: '0.00000001',
      quoteIncrement: '0.01',
      baseMinSize: '0.00001',
    });
    adapter.getCurrentPrice = async () => 50000;
    let orderPosts = 0;
    global.fetch = fetchFixture(async (url, options) => {
      const parsed = new URL(url);
      if (parsed.pathname === '/api/v3/brokerage/orders') {
        orderPosts++;
        const signal = options.signal;
        return {
          ok: true, status: 200, statusText: 'OK',
          json: () => new Promise((_resolve, reject) => {
            const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            if (signal.aborted) onAbort();
            else signal.addEventListener('abort', onAbort, { once: true });
          }),
        };
      }
      throw new Error(`unexpected endpoint ${parsed.pathname}`);
    });

    const pending = assert.rejects(() => adapter.placeLimitBuy('BTC-USDC', 0.001, 50000));
    await flushMicrotasks(); // let the stubbed getProductIncrements() resolve first
    mock.timers.tick(30000);
    await pending;

    assert.equal(orderPosts, 1, 'a stalled placement body read must never trigger a second placement POST');
  });
});

describe('coinbase getOrder response validation', () => {
  it('reports a missing or non-object order as a network error with endpoint metadata', async () => {
    for (const body of [null, {}, { order: null }, { order: [] }]) {
      const adapter = createCoinbaseAdapter(keysPath);
      installFetchMock(() => body);
      await assert.rejects(
        () => adapter.getOrder('order-123'),
        { status: 'network', endpoint: 'GET /api/v3/brokerage/orders/historical/order-123', message: /malformed/ },
      );
    }
  });
});

describe('coinbase cancelOrders batch cancel', () => {
  it('sends one batch_cancel request for a 30-rung ladder and preserves input order', async () => {
    const adapter = createCoinbaseAdapter(keysPath);
    const orderIds = Array.from({ length: 30 }, (_, i) => `rung-${i + 1}`);
    const sentBodies = [];
    global.fetch = fetchFixture(async (url, options) => {
      assert.equal(new URL(url).pathname, '/api/v3/brokerage/orders/batch_cancel');
      assert.equal(options.method, 'POST');
      const body = parseFixtureJson(options.body);
      sentBodies.push(body);
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({
          // Return reversed order to verify mapping by order_id preserves input order.
          results: [...body.order_ids].reverse().map((id) => ({ order_id: id, success: true })),
        }),
      };
    });

    const results = await adapter.cancelOrders(orderIds);
    assert.equal(sentBodies.length, 1, '30 orders must fit in one batch_cancel POST');
    assert.deepEqual(sentBodies[0].order_ids, orderIds);
    assert.deepEqual(results, orderIds.map((orderId) => ({ orderId, success: true })));
  });

  it('chunks calls exceeding 100 order IDs and reports per-order failures or missing results', async () => {
    const adapter = createCoinbaseAdapter(keysPath);
    const orderIds = Array.from({ length: 105 }, (_, i) => `ord-${i + 1}`);
    const chunkSizes = [];
    global.fetch = fetchFixture(async (_url, options) => {
      const body = parseFixtureJson(options.body);
      chunkSizes.push(body.order_ids.length);
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({
          results: body.order_ids
            .filter((id) => id !== 'ord-104') // simulate omitted result entry
            .map((id) => (
              id === 'ord-2'
                ? { order_id: id, success: false, failure_reason: 'ORDER_ALREADY_FILLED' }
                : { order_id: id, success: true }
            )),
        }),
      };
    });

    const results = await adapter.cancelOrders(orderIds);
    assert.deepEqual(chunkSizes, [100, 5]);
    assert.equal(results.length, 105);
    assert.deepEqual(results[1], { orderId: 'ord-2', success: false, errorMessage: 'ORDER_ALREADY_FILLED' });
    assert.deepEqual(results[103], { orderId: 'ord-104', success: false });
    assert.deepEqual(results[104], { orderId: 'ord-105', success: true });
  });

  it('returns an empty array without calling fetch when orderIds is empty', async () => {
    const adapter = createCoinbaseAdapter(keysPath);
    let fetchCalls = 0;
    global.fetch = fetchFixture(async () => {
      fetchCalls++;
      return { ok: true, status: 200, statusText: 'OK', json: async () => ({ results: [] }) };
    });

    assert.deepEqual(await adapter.cancelOrders([]), []);
    assert.equal(fetchCalls, 0);
  });

  it('propagates auth denial errors from batch_cancel', async () => {
    const adapter = createCoinbaseAdapter(keysPath);
    global.fetch = fetchFixture(async () => ({
      ok: false,
      status: 401,
      statusText: 'Unauthorized',
      text: async () => 'Unauthorized',
      json: async () => ({ message: 'Unauthorized' }),
    }));

    await assert.rejects(() => adapter.cancelOrders(['ord-1', 'ord-2']), { status: 401 });
  });
});
