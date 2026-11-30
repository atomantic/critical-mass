// @ts-check
/**
 * Gemini L2 best bid/ask book tests (issue #144)
 *
 * handleL2Updates used to update bestBid only when p > bestBid and bestAsk
 * only when p < bestAsk, ignoring qty=0 removals at the current best. Over a
 * session this ratcheted bestBid to the running high and bestAsk to the
 * running low, producing an inverted/crossed book that fed stale, too-high
 * bids into Gemini entry-order pricing.
 *
 * The fix maintains a real L2 book (price -> qty per side), applies qty=0 as a
 * deletion, and recomputes bestBid = max(bids) / bestAsk = min(asks) after
 * each update. These tests drive the feed through its public interface using
 * the same fake global WebSocket as websocket-feed.test.js and assert on the
 * emitted ticker bid/ask.
 */
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { FakeWebSocket, installFakeWebSocket } = require('./helpers/fake-websocket');

// Installed before the feed connects so it picks up the fake.
const restoreWebSocket = installFakeWebSocket();
after(restoreWebSocket);

const { createGeminiWebSocketFeed } = require('../src/adapters/gemini/websocket');

// Mirror the private feed budgets so these public-interface regression tests
// exercise the exact accepted boundary and the first rejected value.
const MAX_L2_LEVELS_PER_SIDE = 5000;
const MAX_L2_CHANGES_PER_FRAME = MAX_L2_LEVELS_PER_SIDE * 2;

/**
 * Create + open a feed, returning the socket and a getter for the latest
 * ticker. Mock timers are enabled so the heartbeat interval never fires real
 * timers (otherwise the feed leaks a 30s interval and hangs the test process).
 * @param {import('node:test').TestContext} t
 */
const openFeed = (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  FakeWebSocket.instances = [];
  const emitted = [];
  const feed = createGeminiWebSocketFeed('gemini', {
    productId: 'BTC-USD',
    publicOnly: true,
    onTicker: (tk) => { emitted.push(tk); },
  });
  feed.connect();
  const sock = FakeWebSocket.instances[0];
  sock.open();
  return {
    feed,
    sock,
    ticker: () => emitted[emitted.length - 1] ?? null, // most recent
    tickers: () => emitted,                            // every emit
  };
};

/** Emit an l2_updates message with the given [side, price, qty] changes. */
const l2 = (sock, changes) =>
  sock.receive(JSON.stringify({ type: 'l2_updates', symbol: 'BTCUSD', changes }));

describe('Gemini L2 best bid/ask book (issue #144)', () => {
  it('drops best bid to the next level when the top bid is removed (qty=0)', (t) => {
    const { sock, ticker } = openFeed(t);

    // Snapshot: bids 100/99/98, asks 101/102/103
    l2(sock, [
      ['buy', '100', '1'], ['buy', '99', '1'], ['buy', '98', '1'],
      ['sell', '101', '1'], ['sell', '102', '1'], ['sell', '103', '1'],
    ]);
    assert.equal(ticker().bid, 100);
    assert.equal(ticker().ask, 101);

    // Top bid (100) is consumed/removed → best bid must fall to 99, not stick.
    l2(sock, [['buy', '100', '0']]);
    assert.equal(ticker().bid, 99, 'best bid must recompute to the next level after removal');
    assert.equal(ticker().ask, 101);
    assert.ok(ticker().bid < ticker().ask, 'book must not be crossed');
  });

  it('raises best ask to the next level when the top ask is removed (qty=0)', (t) => {
    const { sock, ticker } = openFeed(t);

    l2(sock, [
      ['buy', '100', '1'], ['buy', '99', '1'],
      ['sell', '101', '1'], ['sell', '102', '1'],
    ]);
    assert.equal(ticker().ask, 101);

    // Best ask (101) removed → best ask rises to 102.
    l2(sock, [['sell', '101', '0']]);
    assert.equal(ticker().ask, 102, 'best ask must recompute to the next level after removal');
    assert.equal(ticker().bid, 100);
    assert.ok(ticker().bid < ticker().ask, 'book must not be crossed');
  });

  it('does not ratchet: a lower bid then higher bid both reflect reality', (t) => {
    const { sock, ticker } = openFeed(t);

    l2(sock, [['buy', '100', '1'], ['sell', '105', '1']]);
    assert.equal(ticker().bid, 100);

    // Market drops: 100 removed, new top bid is 95. Old code stayed at 100.
    l2(sock, [['buy', '100', '0'], ['buy', '95', '1']]);
    assert.equal(ticker().bid, 95);

    // Market recovers: new bid at 102 becomes best.
    l2(sock, [['buy', '102', '1']]);
    assert.equal(ticker().bid, 102);
  });

  it('never emits a 0-side or crossed book when a side is emptied', (t) => {
    const { sock, ticker, tickers } = openFeed(t);

    l2(sock, [['buy', '100', '1'], ['sell', '101', '1']]);
    assert.equal(ticker().bid, 100);

    // All bids removed → the bid side is empty. The feed must withhold the
    // ticker rather than emit bid:0 (divide-by-zero in entry pricing) or a
    // stale held bid that the moving ask side could cross.
    l2(sock, [['buy', '100', '0']]);
    // An ask-only update while bids are empty must still not emit.
    l2(sock, [['sell', '102', '1']]);
    const beforeRefill = tickers().length;
    assert.equal(beforeRefill, 1, 'no ticker emitted while the bid side is empty');

    // A real bid refills the side → a fresh, valid book emits.
    l2(sock, [['buy', '95', '1']]);
    assert.equal(ticker().bid, 95);
    assert.equal(ticker().ask, 101);

    // Invariant across EVERY emitted ticker: both sides positive, never crossed.
    for (const tk of tickers()) {
      assert.ok(tk.bid > 0, `emitted bid must be > 0 (got ${tk.bid})`);
      assert.ok(tk.ask > 0, `emitted ask must be > 0 (got ${tk.ask})`);
      assert.ok(tk.bid <= tk.ask, `emitted book must not be crossed (${tk.bid} > ${tk.ask})`);
    }
  });

  it('resets lastPrice on reconnect so the first ticker is not a stale trade price', (t) => {
    const { sock, ticker } = openFeed(t);

    // Snapshot carries an embedded trade → lastPrice becomes 200.
    sock.receive(JSON.stringify({
      type: 'l2_updates', symbol: 'BTCUSD',
      changes: [['buy', '199', '1'], ['sell', '201', '1']],
      trades: [{ tid: 1, price: '200', quantity: '0.1', side: 'buy', timestamp: 1 }],
    }));
    assert.equal(ticker().price, 200);

    // Reconnect, then a fresh snapshot at a much lower range with NO trade.
    sock.peerClose(1006, 'lost');
    t.mock.timers.tick(1000);
    const sock2 = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
    sock2.open();
    l2(sock2, [['buy', '49', '1'], ['sell', '51', '1']]);

    // Price must reflect the fresh book (bestBid 49), not the stale 200 trade.
    assert.equal(ticker().price, 49, 'stale pre-reconnect lastPrice must not survive');
  });

  it('clears the book on reconnect so stale levels do not re-cross the best', (t) => {
    const { sock, ticker } = openFeed(t);

    l2(sock, [['buy', '100', '1'], ['sell', '101', '1']]);
    assert.equal(ticker().bid, 100);

    // Drop the connection; the close path schedules a reconnect.
    sock.peerClose(1006, 'lost');
    t.mock.timers.tick(1000); // RECONNECT_BASE_DELAY → connect() makes a new socket
    const sock2 = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
    assert.notEqual(sock2, sock, 'reconnect must create a fresh socket');
    sock2.open();

    // Fresh snapshot at a much lower range. The old 100 bid must be gone.
    l2(sock2, [['buy', '50', '1'], ['sell', '51', '1']]);
    assert.equal(ticker().bid, 50, 'stale pre-reconnect levels must not survive');
    assert.equal(ticker().ask, 51);
    assert.ok(ticker().bid < ticker().ask, 'book must not be crossed after reconnect');
  });
});

describe('Gemini L2 resource bounds', () => {
  it('reconnects without emitting when one frame exceeds the change budget', (t) => {
    const { feed, sock, ticker, tickers } = openFeed(t);

    l2(sock, [['buy', '100', '1'], ['sell', '101', '1']]);
    const emittedBefore = tickers().length;
    const oversized = Array.from(
      { length: MAX_L2_CHANGES_PER_FRAME + 1 },
      (_, index) => ['buy', String(200 + index), '1']
    );
    l2(sock, oversized);

    assert.equal(sock.closeCalls.length, 1, 'oversized frame must terminate the socket');
    assert.equal(tickers().length, emittedBefore, 'rejected frame must not emit a ticker');

    t.mock.timers.tick(1000);
    const replacement = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
    replacement.open();
    l2(replacement, [['buy', '49', '1'], ['sell', '51', '1']]);
    assert.equal(ticker().bid, 49, 'replacement connection accepts a fresh ordinary snapshot');
    assert.equal(ticker().ask, 51);
    feed.disconnect();
  });

  it('accepts bounded replacement but reconnects before retaining an extra level', (t) => {
    const { feed, sock, ticker, tickers } = openFeed(t);
    const bidsAtLimit = Array.from(
      { length: MAX_L2_LEVELS_PER_SIDE },
      (_, index) => ['buy', String(index + 1), '1']
    );

    l2(sock, bidsAtLimit);
    assert.equal(sock.closeCalls.length, 0, 'the configured retained-level boundary is accepted');

    // Add-before-delete order is legitimate because the frame's final state
    // remains at the bound. The implementation stages and applies removals first.
    l2(sock, [['buy', '5001', '1'], ['buy', '1', '0']]);
    l2(sock, [['sell', '6000', '1']]);
    assert.equal(sock.closeCalls.length, 0, 'same-frame replacement remains connected');
    assert.equal(ticker().bid, 5001);
    assert.equal(ticker().ask, 6000);

    const emittedBefore = tickers().length;
    l2(sock, [['buy', '5002', '1']]);
    assert.equal(sock.closeCalls.length, 1, 'one extra retained level must terminate the socket');
    assert.equal(tickers().length, emittedBefore, 'over-limit state must not reach ticker consumers');

    t.mock.timers.tick(1000);
    const replacement = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
    replacement.open();
    l2(replacement, [['buy', '99', '1'], ['sell', '101', '1']]);
    assert.equal(ticker().bid, 99, 'reconnect rebuilds from the fresh bounded snapshot');
    assert.equal(ticker().ask, 101);
    feed.disconnect();
  });
});
