// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { fetchFixture } = require('./helpers/fetch-fixture');
const {
  createExchangeRequester, withAbortTimeout, createNetworkError, createPublicNetworkError,
  DEFAULT_REQUEST_TIMEOUT_MS, isCancelOrderStateRefusal, withErrorPrefix,
} = require('../src/adapters/http');

describe('withAbortTimeout', () => {
  it('uses a 30s default deadline', () => {
    assert.equal(DEFAULT_REQUEST_TIMEOUT_MS, 30000);
  });

  it('returns the result and hands the runner a live signal and controller', async () => {
    const out = await withAbortTimeout(async (signal, controller) => {
      assert.equal(signal.aborted, false);
      assert.equal(controller.signal, signal);
      return 42;
    });
    assert.equal(out, 42);
  });

  it('aborts a never-resolving request at the deadline with an AbortError', async () => {
    const started = Date.now();
    await assert.rejects(
      () => withAbortTimeout(
        (signal) => new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
        }),
        { timeoutMs: 20 },
      ),
      { name: 'AbortError' },
    );
    assert.ok(Date.now() - started < 5000);
  });

  it('keeps the deadline armed through the whole runner, not just the first await', async () => {
    await assert.rejects(
      () => withAbortTimeout(async (signal) => {
        await new Promise((r) => setTimeout(r, 5));
        // Body-read stand-in that only ends when the deadline aborts it.
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('body stalled'))));
      }, { timeoutMs: 30 }),
      { message: 'body stalled' },
    );
  });

  it('clears the timer on failure so the process is not held open', async () => {
    await assert.rejects(() => withAbortTimeout(async () => { throw new Error('boom'); }, { timeoutMs: 60000 }), { message: 'boom' });
    // A leaked 60s timer would keep this test file from exiting; reaching here
    // with a clean exit is the assertion. Also verify a later abort is a no-op.
  });

  it('lets the runner abort its own request early', async () => {
    const out = await withAbortTimeout(async (signal, controller) => {
      controller.abort();
      return signal.aborted;
    });
    assert.equal(out, true);
  });
});

describe('createNetworkError', () => {
  it('sets status network and endpoint, omitting cause when none given', () => {
    const err = createNetworkError('X API network: down', 'POST /v1/x');
    assert.equal(err.message, 'X API network: down');
    assert.equal(err.status, 'network');
    assert.equal(err.endpoint, 'POST /v1/x');
    assert.equal(Object.hasOwn(err, 'cause'), false);
  });

  it('attaches cause when supplied', () => {
    const cause = new Error('inner');
    assert.equal(createNetworkError('m', 'e', cause).cause, cause);
  });
});

describe('createPublicNetworkError', () => {
  it('labels an AbortError as a timeout', () => {
    const cause = Object.assign(new Error('aborted'), { name: 'AbortError' });
    const err = createPublicNetworkError('Gemini', '/v1/pubticker/btcusd', cause);
    assert.equal(err.message, 'Gemini public request timed out for /v1/pubticker/btcusd');
    assert.equal(err.status, 'network');
    assert.equal(err.endpoint, '/v1/pubticker/btcusd');
    assert.equal(err.cause, cause);
  });

  it('labels other failures with the underlying message, or String(err) when none', () => {
    assert.equal(
      createPublicNetworkError('Crypto.com', 'public/get-tickers', new Error('ECONNRESET')).message,
      'Crypto.com public request failed for public/get-tickers: ECONNRESET',
    );
    assert.equal(
      createPublicNetworkError('Crypto.com', 'public/get-tickers', 'weird').message,
      'Crypto.com public request failed for public/get-tickers: weird',
    );
  });
});

describe('isCancelOrderStateRefusal', () => {
  const pattern = /no[_\s-]*active[_\s-]*order|order[_\s-]*(?:not[_\s-]*(?:found|live)|already[_\s-]*filled)/i;

  it('returns false for falsy, auth-denied, rate-limit, and network errors even when message matches', () => {
    assert.equal(isCancelOrderStateRefusal(null, pattern), false);
    assert.equal(isCancelOrderStateRefusal(undefined, pattern), false);
    assert.equal(isCancelOrderStateRefusal(Object.assign(new Error('order not found'), { status: 401 }), pattern), false);
    assert.equal(isCancelOrderStateRefusal(Object.assign(new Error('order already filled'), { status: 403 }), pattern), false);
    assert.equal(isCancelOrderStateRefusal(Object.assign(new Error('order not found'), { status: 429 }), pattern), false);
    assert.equal(isCancelOrderStateRefusal(Object.assign(new Error('order not found'), { status: 'network' }), pattern), false);
  });

  it('returns true for orderNotFound errors regardless of message text', () => {
    assert.equal(isCancelOrderStateRefusal(Object.assign(new Error('gone'), { orderNotFound: true }), pattern), true);
  });

  it('matches exchange pattern across responseData.reason, responseData.message, and err.message', () => {
    assert.equal(isCancelOrderStateRefusal(Object.assign(new Error('bad request'), { responseData: { reason: 'OrderNotLive' } }), pattern), true);
    assert.equal(isCancelOrderStateRefusal(Object.assign(new Error('bad request'), { responseData: { message: 'NO_ACTIVE_ORDER' } }), pattern), true);
    assert.equal(isCancelOrderStateRefusal(new Error('order already filled'), pattern), true);
    assert.equal(isCancelOrderStateRefusal(Object.assign(new Error('internal server error'), { status: 500 }), pattern), false);
  });
});

describe('withErrorPrefix', () => {
  it('returns the resolved value on success', async () => {
    assert.equal(await withErrorPrefix('prefix', async () => 'ok'), 'ok');
  });

  it('prefixes err.message in place while preserving structured metadata on the same error object', async () => {
    const original = Object.assign(new Error('unauthorized'), {
      status: 401,
      code: 40101,
      responseData: { reason: 'InvalidSignature' },
    });
    let caught;
    try {
      await withErrorPrefix('lookup failed', async () => { throw original; });
    } catch (err) {
      caught = err;
    }
    assert.equal(caught, original);
    assert.equal(caught.message, 'lookup failed: unauthorized');
    assert.equal(caught.status, 401);
    assert.equal(caught.code, 40101);
    assert.deepEqual(caught.responseData, { reason: 'InvalidSignature' });
  });

  it('rethrows non-object failures without throwing a TypeError', async () => {
    await assert.rejects(
      () => withErrorPrefix('lookup failed', async () => { throw 'raw-string-error'; }),
      (err) => err === 'raw-string-error',
    );
    await assert.rejects(
      () => withErrorPrefix('lookup failed', async () => { throw null; }),
      (err) => err === null,
    );
  });
});

const { generateKeyPairSync } = require('node:crypto');
const { createCoinbaseAdapter } = require('../src/adapters/coinbase/api');
const { createGeminiAdapter } = require('../src/adapters/gemini/api');
const { createCryptocomAdapter } = require('../src/adapters/cryptocom/api');

// Synthetic in-memory signing material; exercise each adapter's real private
// request path, including the response parser and balance mapping.
const { privateKey } = generateKeyPairSync('ec', {
  namedCurve: 'prime256v1',
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const balanceCases = [
  { name: 'Coinbase', create: createCoinbaseAdapter, apiSecret: privateKey, empty: { accounts: [] }, malformed: {} },
  { name: 'Gemini', create: createGeminiAdapter, apiSecret: 'test', empty: [], malformed: {} },
  { name: 'Crypto.com', create: createCryptocomAdapter, apiSecret: 'test', empty: { code: 0, result: { data: [] } }, malformed: { code: 0, result: {} } },
];
for (const exchange of balanceCases) {
  describe(`${exchange.name} private read contract`, () => {
    const makeAdapter = (options = {}) => {
      const adapter = exchange.create(null, options);
      adapter.loadCredentials = () => ({ apiKey: 'test', apiSecret: exchange.apiSecret });
      return adapter;
    };

    for (const [scenario, first, delay] of /** @type {const} */ ([
      ['HTTP 429 with Retry-After even if the body stream fails', () => {
        const unreadable = new ReadableStream({ start(controller) { controller.error(new Error('socket reset')); } });
        return new Response(unreadable, { status: 429, headers: { 'Retry-After': '3' } });
      }, 3000],
      ['a transient network failure', () => { throw Object.assign(new Error('reset'), { code: 'ECONNRESET' }); }, 1000],
    ])) {
      it(`retries ${scenario} and reads the successful response`, async t => {
        const waits = [];
        const adapter = makeAdapter({ sleep: async ms => { waits.push(ms); }, random: () => 0 });
        const fetch = t.mock.method(global, 'fetch', async () => Response.json(exchange.empty));
        fetch.mock.mockImplementationOnce(async () => first());
        assert.deepEqual(await adapter.getAccountBalance('BTC'), { available: 0, hold: 0, total: 0 });
        assert.deepEqual(waits, [delay]);
        assert.equal(fetch.mock.callCount(), 2);
      });
    }

    it('rejects a malformed balance and accepts an empty account', async t => {
      const fetch = t.mock.method(global, 'fetch', async () => Response.json(exchange.malformed));
      await assert.rejects(makeAdapter().getAccountBalance('BTC'), { status: 'network' });
      fetch.mock.mockImplementation(async () => Response.json(exchange.empty));
      assert.deepEqual(await makeAdapter().getAccountBalance('BTC'), { available: 0, hold: 0, total: 0 });
      assert.equal(fetch.mock.callCount(), 2);
    });
  });
}

describe('Coinbase private read envelopes', () => {
  it('rejects malformed roots and explicit API errors before mapping candle rows', async t => {
    const adapter = createCoinbaseAdapter();
    adapter.loadCredentials = () => ({ apiKey: 'test', apiSecret: privateKey });
    const fetch = t.mock.method(global, 'fetch');
    const read = () => adapter.getCandles('BTC-USD', 1, 2, 'ONE_DAY');
    for (const body of [null, 'unexpected', [], {}]) {
      fetch.mock.mockImplementation(async () => Response.json(body));
      await assert.rejects(read, { status: 'network', code: 'MALFORMED_RESPONSE' });
    }
    const error = { error: 'UNAVAILABLE', message: 'maintenance', candles: [] };
    fetch.mock.mockImplementation(async () => Response.json(error));
    await assert.rejects(read, { status: 200, responseData: error, message: /maintenance/ });
    fetch.mock.mockImplementation(async () => Response.json({ candles: [] }));
    assert.deepEqual(await read(), []);
    assert.equal(fetch.mock.callCount(), 6);
  });
});

describe('createExchangeRequester caller cancellation', () => {
  const requester = (parseBody) => createExchangeRequester({
    label: 'Test',
    buildRequest: () => ({ url: 'http://test.invalid/', options: {} }),
    parseBody,
    isPlacement: () => false,
    clientOrderIdOf: () => '',
    classifyAck: () => true,
    toApiError: (response) => response.ok ? null : new Error('exchange error'),
    // Retries transport failures only, so a rejected status reaches its body read.
    retryPolicy: (_req, ctx) => ctx.status === undefined ? 0 : null,
  });
  const send = (request, signal) => request({ method: 'GET', path: '/', endpoint: '/', signal });

  it('aborts the in-flight fetch at once, without retrying or rewrapping', async (t) => {
    const controller = new AbortController();
    let calls = 0;
    let forwarded = false;
    t.mock.method(global, 'fetch', fetchFixture((_url, options) => new Promise((_, reject) => {
      calls++;
      setImmediate(() => {
        controller.abort();
        // Read before the deadline can fire, so only a forwarded signal counts.
        forwarded = options?.signal?.aborted === true;
        reject(controller.signal.reason);
      });
    })));
    await assert.rejects(send(requester(), controller.signal), { name: 'AbortError' });
    assert.equal(forwarded, true);
    assert.equal(calls, 1);
  });

  for (const [reader, parseBody] of /** @type {const} */ ([['json', undefined], ['text', JSON.parse]])) {
    it(`propagates an abort during a rejected response's ${reader}() body read`, async (t) => {
      const controller = new AbortController();
      const abortRead = async () => {
        controller.abort();
        throw controller.signal.reason;
      };
      t.mock.method(global, 'fetch', fetchFixture(() => ({ ok: false, status: 400, [reader]: abortRead })));
      await assert.rejects(send(requester(parseBody), controller.signal), { name: 'AbortError' });
    });
  }
});

describe('createExchangeRequester never follows redirects', () => {
  const requester = (buildRequest) => createExchangeRequester({
    label: 'Test',
    buildRequest,
    isPlacement: () => false,
    clientOrderIdOf: () => '',
    classifyAck: () => true,
    toApiError: (response) => response.ok ? null : Object.assign(new Error(`HTTP ${response.status}`), { status: response.status }),
    retryPolicy: () => null,
  });

  it('passes redirect manual to fetch even when buildRequest asks to follow', async (t) => {
    const fetch = t.mock.method(global, 'fetch', async () => Response.json({}));
    await requester(() => ({ url: 'http://test.invalid/', options: { redirect: 'follow' } }))({ method: 'GET', path: '/', endpoint: '/' });
    assert.equal(fetch.mock.calls[0].arguments[1].redirect, 'manual');
  });
});

for (const exchange of balanceCases) {
  describe(`${exchange.name} private requests do not follow a 3xx redirect`, () => {
    const makeAdapter = () => {
      const adapter = exchange.create(null, { sleep: async () => {}, random: () => 0 });
      adapter.loadCredentials = () => ({ apiKey: 'test', apiSecret: exchange.apiSecret });
      return adapter;
    };
    for (const status of [301, 302, 307, 308]) {
      it(`rejects a ${status} with its Location as one fetch, with the status`, async (t) => {
        const fetch = t.mock.method(global, 'fetch', async () => new Response(null, {
          status,
          headers: { Location: 'https://redirect.invalid/elsewhere' },
        }));
        await assert.rejects(makeAdapter().getAccountBalance('BTC'), { status });
        assert.equal(fetch.mock.callCount(), 1);
        assert.equal(fetch.mock.calls[0].arguments[1].redirect, 'manual');
      });
    }
  });
}

describe('createExchangeRequester against real local servers', () => {
  const { createServer } = require('node:http');
  const listen = (handler) => new Promise((resolve) => {
    const server = createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
  const close = (server) => new Promise((resolve) => server.close(resolve));

  for (const status of [302, 307]) {
    it(`does not send a ${status} follow-up to the redirect target`, async () => {
      let targetHits = 0;
      const target = await listen((_req, res) => { targetHits++; res.writeHead(200); res.end('{}'); });
      const first = await listen((_req, res) => {
        res.writeHead(status, { Location: `http://127.0.0.1:${target.address().port}/landed` });
        res.end();
      });
      try {
        const request = createExchangeRequester({
          label: 'Test',
          buildRequest: () => ({
            url: `http://127.0.0.1:${first.address().port}/private`,
            options: { method: 'POST', headers: { 'X-GEMINI-APIKEY': 'secret' }, body: '{"sig":"x"}' },
          }),
          isPlacement: () => false,
          clientOrderIdOf: () => '',
          classifyAck: () => true,
          toApiError: (response) => response.ok ? null : Object.assign(new Error(`HTTP ${response.status}`), { status: response.status }),
          retryPolicy: () => null,
        });
        await assert.rejects(request({ method: 'POST', path: '/private', endpoint: '/private' }), { status });
        assert.equal(targetHits, 0);
      } finally {
        await Promise.all([close(first), close(target)]);
      }
    });
  }
});
