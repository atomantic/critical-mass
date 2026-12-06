// @ts-check
/**
 * Gemini top-of-book tests (issue #144)
 *
 * The feed used to keep a local L2 book and only moved bestBid up / bestAsk
 * down, so a removed level left a stale crossed book in entry pricing. It now
 * takes Gemini's bookTicker stream, which sends the current best bid and ask
 * on every message. These tests drive that stream through the public feed and
 * assert the ticker withheld when a side is missing or the quote is crossed,
 * and that a reconnect cannot republish the previous trade price.
 */
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { FakeWebSocket, installFakeWebSocket } = require('./helpers/fake-websocket');
const { REGIME_DEFAULTS } = require('../shared/regime-fields.mjs');
const { createHealthMonitor } = require('../src/engine/health-monitor');

const restoreWebSocket = installFakeWebSocket();
after(restoreWebSocket);

const { createGeminiWebSocketFeed } = require('../src/adapters/gemini/websocket');

/**
 * Create + open a feed, returning the socket and a getter for the latest
 * ticker. Mock timers keep the heartbeat from running on the real clock.
 * @param {import('node:test').TestContext} t
 * @param {() => void} [recordTickerUpdate]
 */
const openFeed = (t, recordTickerUpdate) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 100_000 });
  FakeWebSocket.instances = [];
  const emitted = [];
  const trades = [];
  const feed = createGeminiWebSocketFeed('gemini', {
    productId: 'BTC-USD',
    publicOnly: true,
    onTicker: (tk) => {
      emitted.push(tk);
      recordTickerUpdate?.();
    },
    onTrade: (trade) => { trades.push(trade); },
  });
  feed.connect();
  const sock = FakeWebSocket.instances[0];
  sock.open();
  return {
    feed,
    sock,
    trades: () => trades,
    ticker: () => emitted[emitted.length - 1] ?? null,
    tickers: () => emitted,
  };
};

const book = (sock, fields) =>
  sock.receive(JSON.stringify({ s: 'btcusd', ...fields }));

describe('Gemini bookTicker top of book (issue #144)', () => {
  it('subscribes to the top of book and trades, not the full L2 firehose', (t) => {
    const { sock } = openFeed(t);
    assert.equal(sock.sent.length, 1);
    const request = sock.frames[0];
    assert.equal(request.method, 'subscribe');
    assert.deepEqual(request.params, ['btcusd@bookTicker', 'btcusd@trade']);
  });

  it('keeps market data healthy while valid book tickers change only in size', (t) => {
    const health = createHealthMonitor('gemini', REGIME_DEFAULTS);
    const { sock, ticker, tickers } = openFeed(t, health.recordTickerUpdate);
    health.recordWsStatus(true);

    book(sock, { b: '100', a: '101', c: '100.5' });
    assert.equal(ticker().bid, 100);
    assert.equal(ticker().ask, 101);
    assert.equal(ticker().price, 100.5);

    t.mock.timers.tick(20_000);
    book(sock, { b: '100', B: '4', a: '101', A: '9', c: '100.5' });
    t.mock.timers.tick(20_000);
    assert.equal(tickers().length, 2);
    assert.equal(health.checkHealth({ openOrderCount: 0 }).mode, 'ACTIVE');

    t.mock.timers.tick(11_000);
    assert.equal(health.checkHealth({ openOrderCount: 0 }).reason, 'stale_data:31s');
  });

  it('follows a new best bid and ask instead of keeping the old top', (t) => {
    const { sock, ticker } = openFeed(t);

    book(sock, { b: '100', a: '105' });
    assert.equal(ticker().bid, 100);
    assert.equal(ticker().price, 100, 'with no last trade, price is the bid');

    // The exchange already removed 100 and reports 95 as the best.
    book(sock, { b: '95', a: '105' });
    assert.equal(ticker().bid, 95);

    book(sock, { b: '102', a: '106' });
    assert.equal(ticker().bid, 102);
    assert.equal(ticker().ask, 106);
  });

  it('never emits a missing side or a crossed quote', (t) => {
    const { sock, ticker, tickers } = openFeed(t);

    book(sock, { b: '100', a: '101' });
    assert.equal(tickers().length, 1);

    // A missing/zero side with a changed opposite side must clear the stale
    // side rather than emitting the old bid alongside the new ask.
    book(sock, { b: '0', a: '105' });
    book(sock, { a: '106' });
    book(sock, { b: '110', a: '101' });
    book(sock, { b: '0', a: '120' });
    assert.equal(tickers().length, 1, 'no ticker while a side is missing or the quote is crossed');
    assert.equal(ticker().bid, 100);

    book(sock, { b: '95', a: '102' });
    assert.equal(ticker().bid, 95);
    assert.equal(ticker().ask, 102);

    for (const tk of tickers()) {
      assert.ok(tk.bid > 0, `emitted bid must be > 0 (got ${tk.bid})`);
      assert.ok(tk.ask > 0, `emitted ask must be > 0 (got ${tk.ask})`);
      assert.ok(tk.bid <= tk.ask, `emitted book must not be crossed (${tk.bid} > ${tk.ask})`);
    }
  });

  it('maps the buyer-is-maker flag to the taker side', (t) => {
    const { sock, trades, ticker } = openFeed(t);
    book(sock, { b: '99', a: '101', c: '100' });
    sock.receive(JSON.stringify({ s: 'btcusd', t: 11, p: '100', q: '0.5', m: false }));
    sock.receive(JSON.stringify({ s: 'btcusd', t: 12, p: '101', q: '0.25', m: true }));
    assert.deepEqual(trades().map((trade) => trade.side), ['buy', 'sell']);
    assert.equal(ticker().price, 101);
  });

  it('resets the last price on reconnect so the first ticker is the fresh quote', (t) => {
    const { sock, ticker } = openFeed(t);

    book(sock, { b: '199', a: '201', c: '200' });
    assert.equal(ticker().price, 200);

    sock.peerClose(1006, 'lost');
    t.mock.timers.tick(1000);
    const sock2 = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
    sock2.open();
    book(sock2, { b: '49', a: '51' });

    assert.equal(ticker().price, 49, 'stale pre-reconnect lastPrice must not survive');
    assert.equal(ticker().bid, 49);
    assert.equal(ticker().ask, 51);
  });

  it('ignores a quote for a different symbol', (t) => {
    const { sock, tickers } = openFeed(t);
    book(sock, { s: 'ethusd', b: '100', a: '101' });
    assert.equal(tickers().length, 0);
    book(sock, { b: '100', a: '101' });
    assert.equal(tickers().length, 1);
  });

  it('drops malformed trade frames without forwarding bogus sides or zero sizes', (t) => {
    const { sock, trades } = openFeed(t);
    sock.receive(JSON.stringify({ s: 'btcusd', t: 1, p: '100', q: '1', m: 'nope' }));
    sock.receive(JSON.stringify({ s: 'btcusd', t: 2, p: '100', q: '0', m: false }));
    sock.receive(JSON.stringify({ s: 'btcusd', t: 3, p: '0', q: '1', m: true }));
    sock.receive(JSON.stringify({ s: 'btcusd', t: 4, p: '100abc', q: '1', m: false }));
    assert.equal(trades().length, 0);
  });

  it('pings during quiet markets so an idle socket stays alive when Gemini answers', (t) => {
    const { feed, sock } = openFeed(t);
    const sentBefore = sock.frames.length;

    for (let i = 0; i < 4; i++) {
      t.mock.timers.tick(30_000);
      const lastSent = sock.frames[sock.frames.length - 1];
      assert.deepEqual(lastSent, { id: 'ping', method: 'ping', params: {} });
      sock.receive(JSON.stringify({ id: 'ping', status: 200, result: {} }));
    }

    assert.equal(sock.frames.length - sentBefore, 4);
    assert.equal(sock.closeCalls.length, 0);
    assert.equal(feed.isActive(), true);
    feed.disconnect();
  });
});
