// @ts-check
/**
 * Telegram daily summary fault isolation (issue #3003): a fund whose state
 * cannot be read yields a warning line instead of aborting the summary, healthy
 * dry-run funds report paper state, and the daily stats reset still runs.
 *
 * No network: fetch is stubbed. Config is served from mocked fs.
 */
const { fetchFixture, parseFixtureJson } = require('./helpers/fetch-fixture');
const { describe, it, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const configUtils = require('../src/config/config-utils');
const dryRunState = require('../src/engine/dry-run-state');
const { tradeEvents } = require('../src/trade-events');
const { createNotifier } = require('../src/gateway/notifier');
const { STATE_FILE, flushNotifierState, resetNotifierStateCache } = require('../src/gateway/daily-summary');

const BASE_CONFIG_FILE = path.join(__dirname, '..', 'config.json');
const NOTIFICATIONS = {
  enabled: true,
  telegram: { botToken: 'FAKE:TEST-TOKEN', chatId: 'chat-1' },
  events: {},
  rateLimitMs: 5000,
  dailySummaryHour: 20,
  quietHours: { enabled: false, start: 23, end: 7 },
};

const BASE = {
  exchanges: {
    coinbase: {
      pairs: {
        'BTC-USDC': { productId: 'BTC-USDC', enabled: true, dryRun: true },
        'ETH-USDC': { productId: 'ETH-USDC', enabled: true, dryRun: true },
      },
    },
  },
  global: { notifications: NOTIFICATIONS },
};

/** @param {{exchanges: Object, global: Object}} [config] */
const setupFsMocks = (config = BASE) => {
  configUtils._resetConfigCacheForTests();
  // The summary baselines are a real file in the disposable test data dir.
  const { existsSync, readFileSync } = fs;
  mock.method(fs, 'existsSync', (filePath) => (filePath === STATE_FILE
    ? existsSync(filePath)
    : filePath === BASE_CONFIG_FILE));
  mock.method(fs, 'readFileSync', (filePath, ...rest) => {
    if (filePath === STATE_FILE) return readFileSync(filePath, ...rest);
    if (filePath === BASE_CONFIG_FILE) return JSON.stringify(config);
    throw new Error(`ENOENT: ${filePath}`);
  });
  mock.method(fs, 'statSync', (filePath) => {
    if (filePath === BASE_CONFIG_FILE) return { mtimeMs: 1 };
    throw Object.assign(new Error(`ENOENT: ${filePath}`), { code: 'ENOENT' });
  });
};

describe('Telegram daily summary fault isolation (issue #3003)', () => {
  let originalFetch;
  let notifier;

  afterEach(async () => {
    if (notifier) await notifier.stop();
    notifier = null;
    await flushNotifierState().catch(() => {});
    resetNotifierStateCache();
    global.fetch = originalFetch;
    mock.restoreAll();
    configUtils._resetConfigCacheForTests();
    fs.rmSync(STATE_FILE, { force: true });
  });

  const settle = async () => { for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

  it('reports the dashboard realized return and its daily delta in the fund quote currency', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date(2024, 0, 1, 12).getTime() });
    setupFsMocks({
      exchanges: { coinbase: { pairs: { 'ETH-BTC': { productId: 'ETH-BTC', enabled: true } } } },
      global: { notifications: NOTIFICATIONS },
    });
    originalFetch = global.fetch;
    const texts = [];
    global.fetch = fetchFixture(async (url, options) => {
      texts.push(String(parseFixtureJson(options.body).text));
      return { ok: true, status: 200, statusText: 'OK', json: async () => ({}) };
    });
    let realizedReturn = 0;
    notifier = createNotifier({
      requestStatus: async () => ({
        success: true,
        status: {
          position: { totalAsset: 1, realizedPnL: 0.001, unrealizedPnL: 0.0001 },
          market: { lastPrice: 0.05 },
          apy: { realizedReturn },
        },
      }),
    });
    notifier.start();

    t.mock.timers.tick(8 * 60 * 60 * 1000);
    await settle();
    realizedReturn = 0.0035;
    t.mock.timers.tick(24 * 60 * 60 * 1000);
    await settle();

    assert.equal(texts.length, 2);
    assert.match(texts[0], /n\/a \(first summary\)/);
    assert.match(texts[0], /Realized all-time: 0\.00000000 BTC/);
    assert.match(texts[1], /Realized since Jan 1.*: \+0\.00350000 BTC/);
    assert.match(texts[1], /Realized all-time: 0\.00350000 BTC/);
    for (const text of texts) assert.doesNotMatch(text, /\$/);
  });

  it('sends nothing at the summary hour when the daily summary is off (issue #3093)', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date(2024, 0, 1, 12).getTime() });
    setupFsMocks({ ...BASE, global: { notifications: { ...NOTIFICATIONS, dailySummaryEnabled: false } } });
    originalFetch = global.fetch;
    let sends = 0;
    global.fetch = fetchFixture(async () => {
      sends += 1;
      return { ok: true, status: 200, statusText: 'OK', json: async () => ({}) };
    });
    notifier = createNotifier();
    notifier.start();
    t.mock.timers.tick(48 * 60 * 60 * 1000);
    await settle();
    assert.equal(sends, 0);
  });

  it('sends healthy funds and resets stats when one dry-run fund state is unreadable', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date(2024, 0, 1, 12).getTime() });
    setupFsMocks();

    mock.method(dryRunState, 'peekState', (exchange, pair) => {
      if (pair === 'BTC-USDC') throw new Error('Unexpected token in regime-state.json');
      return { isDryRun: true, position: { totalAsset: 0.5, realizedPnL: 3, cycleBuys: 2, cyclesCompleted: 1 }, regime: { mode: 'calm' } };
    });

    originalFetch = global.fetch;
    const bodies = [];
    global.fetch = fetchFixture(async (url, options) => {
      bodies.push(parseFixtureJson(options.body));
      return { ok: true, status: 200, statusText: 'OK', json: async () => ({}) };
    });

    const flush = async () => { for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

    notifier = createNotifier();
    notifier.start();
    // Seed a counted message so the daily reset is observable: one buy event
    // sent after the rate-limit window bumps dailySent to 1 before the summary.
    tradeEvents.emit('trade', { type: 'buy_filled', exchange: 'coinbase', message: 'seed', data: {}, timestamp: new Date().toISOString() });
    t.mock.timers.tick(NOTIFICATIONS.rateLimitMs);
    await flush();
    assert.equal(notifier.getStats().dailySent, 1, 'a counted message exists before the summary');
    t.mock.timers.tick(8 * 60 * 60 * 1000 - NOTIFICATIONS.rateLimitMs);
    await flush();

    const summary = bodies.map((b) => String(b.text)).find((text) => text.includes('Daily Summary'));
    assert.ok(summary, 'the daily summary was sent despite the unreadable fund');
    assert.match(summary, /ETH-USDC/, 'the healthy dry-run fund is still reported');
    assert.match(summary, /Realized all-time: \$3\.00/, 'dry-run fund shows its paper P&L');
    assert.match(summary, /BTC-USDC.*state unreadable/, 'the unreadable fund renders a warning line');
    // Counters reset before the send, so the summary itself is the only message
    // counted for the new day (a skipped reset would leave the pre-summary tally).
    assert.equal(notifier.getStats().dailySent, 1, 'daily counters reset before the summary is sent');
    assert.equal(notifier.getStats().dailyErrors, 0);
  });
});
