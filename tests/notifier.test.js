// @ts-check
/**
 * Coverage for the Telegram notification pipeline (issue #426):
 * shouldSendEvent/isQuietHours gating order, enqueue/flushQueue batching,
 * sendTelegram error handling, stop()'s flush-then-unsubscribe contract,
 * scheduleDailySummary's delay computation, and updateConfig's reschedule.
 *
 * No real network calls: `fetch` is stubbed throughout. No writes to the
 * repo's real data/ files: config is served from mocked `fs`.
 */
const { fetchFixture, parseFixtureJson } = require('./helpers/fetch-fixture');
const { describe, it, before, after, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const configUtils = require('../src/config/config-utils');
const { APP_ROOT, DATA_DIR } = require('../src/config/paths');
const { NOTIFICATION_DEFAULTS } = require('../src/config/settings/notification');
const { tradeEvents } = require('../src/trade-events');
const { NOTIFICATION_EVENTS } = require('../shared/notification-events.mjs');
const {
  createNotifier,
  escapeTelegramMarkdown,
  formatFundSummaryLines,
  isQuietHours,
  shouldSendEvent,
  resolveNotificationEventKey,
  computeDailySummaryDelay,
  CRITICAL_EVENTS,
} = require('../src/gateway/notifier');
const { STATE_FILE, readNotifierState, flushNotifierState, resetNotifierStateCache } = require('../src/gateway/daily-summary');

const { existsSync: realExistsSync, readFileSync: realReadFileSync } = fs;

// issue #397 — Telegram's legacy Markdown parse_mode rejects unescaped
// reserved characters with an HTTP 400 "can't parse entities" error, which
// silently drops delivery of the entire message (not just the offending
// character). Trade event messages built by regime-engine/risk-manager are
// plain text (e.g. "[DRY-RUN]", "usdc_cap_exceeded"), not intentional
// markdown, so they must be escaped before being sent.
describe('escapeTelegramMarkdown (issue #397)', () => {
  it('escapes square brackets used for tags like [DRY-RUN]', () => {
    assert.equal(escapeTelegramMarkdown('[DRY-RUN] 0.001 BTC @ $50000'), '\\[DRY-RUN\\] 0.001 BTC @ $50000');
  });

  it('escapes brackets used for merge/partial-fill annotations', () => {
    assert.equal(escapeTelegramMarkdown('0.5 BTC @ $50000 [merged→giant]'), '0.5 BTC @ $50000 \\[merged→giant\\]');
    assert.equal(escapeTelegramMarkdown('PnL=$1.23 [PARTIAL]'), 'PnL=$1.23 \\[PARTIAL\\]');
    assert.equal(escapeTelegramMarkdown('PnL=$1.23 [merge-snapshot]'), 'PnL=$1.23 \\[merge-snapshot\\]');
  });

  it('escapes underscores in identifiers like usdc_cap_exceeded', () => {
    assert.equal(escapeTelegramMarkdown('Risk limit triggered: usdc_cap_exceeded'), 'Risk limit triggered: usdc\\_cap\\_exceeded');
  });

  it('escapes asterisks and backticks', () => {
    assert.equal(escapeTelegramMarkdown('50% *bonus* applied `now`'), '50% \\*bonus\\* applied \\`now\\`');
  });

  it('escapes every reserved character together without dropping any text', () => {
    const input = 'order_id [abc123] *urgent* `code`';
    const escaped = escapeTelegramMarkdown(input);
    assert.equal(escaped, 'order\\_id \\[abc123\\] \\*urgent\\* \\`code\\`');
    // Stripping every backslash recovers the original text exactly.
    assert.equal(escaped.replace(/\\/g, ''), input);
  });

  it('leaves plain text with no reserved characters unchanged', () => {
    assert.equal(escapeTelegramMarkdown('Buy filled: 0.00012345 BTC @ $50000.00'), 'Buy filled: 0.00012345 BTC @ $50000.00');
  });

  it('handles non-string / nullish input defensively', () => {
    assert.equal(escapeTelegramMarkdown(undefined), '');
    assert.equal(escapeTelegramMarkdown(null), '');
    assert.equal(escapeTelegramMarkdown(42), '');
  });
});

// issue #397 — sendDailySummary previously iterated getConfiguredExchanges()
// and read productId off the regime config (which doesn't carry it), so
// non-BTC funds were mislabeled as BTC and secondary funds on an exchange
// were dropped entirely. formatFundSummaryLines is the pure per-fund
// formatting step extracted from sendDailySummary so this can be verified
// without touching disk/network.
describe('formatFundSummaryLines multi-fund daily summary (issue #397)', () => {
  const state = {
    regime: { mode: 'active' },
    position: { totalAsset: 0.25, realizedPnL: 123.45, cyclesCompleted: 3, cycleBuys: 2 },
  };

  it('resolves the base currency from the fund config productId, not the regime config', () => {
    const lines = formatFundSummaryLines('coinbase', 'ETH-USDC', state, { productId: 'ETH-USDC' });
    assert.match(lines[0], /coinbase/);
    assert.match(lines[0], /ETH-USDC/);
    assert.match(lines[1], /ETH/);
    assert.doesNotMatch(lines[1], /BTC/);
  });

  it('labels each fund with its exchange and pair so multiple funds on one exchange are distinguishable', () => {
    const btcLines = formatFundSummaryLines('coinbase', 'BTC-USDC', state, { productId: 'BTC-USDC' });
    const ethLines = formatFundSummaryLines('coinbase', 'ETH-USDC', state, { productId: 'ETH-USDC' });
    assert.notEqual(btcLines[0], ethLines[0]);
    assert.match(btcLines[0], /BTC-USDC/);
    assert.match(ethLines[0], /ETH-USDC/);
  });

  it('falls back to BTC when the fund config has no productId', () => {
    const lines = formatFundSummaryLines('coinbase', 'BTC-USDC', state, {});
    assert.match(lines[1], /BTC/);
  });

  it('escapes Crypto.com pair separators in the Markdown daily summary', () => {
    const lines = formatFundSummaryLines('cryptocom', 'CRO_USD', state, { productId: 'CRO_USD' });
    assert.equal(lines[0], '*cryptocom* CRO\\_USD (active)');
    assert.equal(lines[1], '  Position: 0.25000000 CRO');
  });

  it('defaults position/pnl/cycle fields when state is missing pieces', () => {
    const lines = formatFundSummaryLines('kraken', 'BTC-USD', {}, { productId: 'BTC-USD' });
    assert.match(lines[0], /N\/A/);
    assert.match(lines[1], /0\.00000000 BTC/);
    assert.match(lines[2], /n\/a \(first summary\)/);
    assert.match(lines[6], /\$0\.00/);
    assert.match(lines[7], /Cycles: 0, Current buys: 0/);
  });

  it('formats position, delta since the baseline, fills, reserves at mark and unrealized P&L', () => {
    const lines = formatFundSummaryLines('coinbase', 'SOL-USDC', {
      ...state,
      market: { lastPrice: 100 },
      position: { ...state.position, realizedAssetPnL: 0.5, unrealizedPnL: -4.5 },
    }, { productId: 'SOL-USDC' }, {
      baseline: { date: new Date(2024, 0, 1, 20).toISOString(), realizedPnL: 100 },
      fills: [{ orderId: 'a', side: 'buy' }, { orderId: 'a', side: 'buy' }, { orderId: 'b', side: 'sell' }],
    });
    assert.match(lines[1], /0\.25000000 SOL/);
    assert.match(lines[2], /since Jan 1.*: \+\$23\.45$/);
    assert.match(lines[3], /: 2 \(1 buy, 1 sell\)$/);
    assert.match(lines[4], /0\.50000000 SOL \(\$50\.00\)/);
    assert.match(lines[5], /-\$4\.50/);
    assert.match(lines[6], /\$123\.45/);
    assert.match(lines[7], /Cycles: 3, Current buys: 2/);
  });

  it('uses the quote currency, never $, for a BTC-quoted fund', () => {
    const lines = formatFundSummaryLines('coinbase', 'ETH-BTC', {
      market: { lastPrice: 0.05 },
      position: { totalAsset: 2, realizedPnL: 0.003, realizedAssetPnL: 0.1, unrealizedPnL: -0.0002 },
    }, { productId: 'ETH-BTC' }, { baseline: { date: new Date().toISOString(), realizedPnL: 0.001 } });
    assert.doesNotMatch(lines.join('\n'), /\$/);
    assert.match(lines[2], /\+0\.00200000 BTC/);
    assert.match(lines[4], /0\.00500000 BTC/);
    assert.match(lines[5], /-0\.00020000 BTC/);
  });
});

const BASE_CONFIG_FILE = path.join(__dirname, '..', 'config.json');
const USER_CONFIG_FILE = path.join(require('../src/config/paths').DATA_DIR, 'config.json');

// Mirrors src/gateway/notifier.js MAX_MESSAGE_LENGTH (not exported: it's an internal
// batching constant, not part of the module's public contract).
const MAX_MESSAGE_LENGTH = 4000;

/** Serve a static, fs-mocked notification config for config-utils. */
const setupFsMocks = (notifications) => {
  configUtils._resetConfigCacheForTests();
  const base = { exchanges: {}, global: { notifications } };

  mock.method(fs, 'existsSync', (filePath) => filePath === BASE_CONFIG_FILE);
  mock.method(fs, 'readFileSync', (filePath) => {
    if (filePath === BASE_CONFIG_FILE) return JSON.stringify(base);
    throw new Error(`ENOENT: ${filePath}`);
  });
  mock.method(fs, 'statSync', (filePath) => {
    if (filePath === BASE_CONFIG_FILE) return { mtimeMs: 1 };
    const err = Object.assign(new Error(`ENOENT: ${filePath}`), { code: 'ENOENT' });
    throw err;
  });
};

/** Default notification config used by the createNotifier() integration tests. */
const RUNNING_CONFIG = {
  enabled: true,
  telegram: { botToken: 'FAKE:TEST-TOKEN', chatId: 'chat-1' },
  events: {},
  rateLimitMs: 5000,
  dailySummaryHour: 20,
  quietHours: { enabled: false, start: 23, end: 7 },
};

/** Let queued microtasks (fetch mock resolution, .json() await, etc) settle. */
const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

describe('isQuietHours (pure)', () => {
  it('is always false when quiet hours are disabled', () => {
    for (const hour of [0, 12, 23]) {
      assert.equal(isQuietHours({ enabled: false, start: 23, end: 7 }, new Date(2024, 0, 1, hour)), false);
    }
  });

  it('same-day range [start, end) is inclusive of start, exclusive of end', () => {
    const quietHours = { enabled: true, start: 1, end: 5 };
    assert.equal(isQuietHours(quietHours, new Date(2024, 0, 1, 0, 59)), false);
    assert.equal(isQuietHours(quietHours, new Date(2024, 0, 1, 1, 0)), true);
    assert.equal(isQuietHours(quietHours, new Date(2024, 0, 1, 4, 59)), true);
    assert.equal(isQuietHours(quietHours, new Date(2024, 0, 1, 5, 0)), false);
  });

  it('overnight range (start > end, e.g. 23-7) wraps past midnight', () => {
    const quietHours = { enabled: true, start: 23, end: 7 };
    assert.equal(isQuietHours(quietHours, new Date(2024, 0, 1, 2, 0)), true, '02:00 is inside 23->7');
    assert.equal(isQuietHours(quietHours, new Date(2024, 0, 1, 23, 0)), true, '23:00 is inside 23->7');
    assert.equal(isQuietHours(quietHours, new Date(2024, 0, 1, 6, 59)), true, '06:59 is inside 23->7');
    assert.equal(isQuietHours(quietHours, new Date(2024, 0, 1, 7, 0)), false, '07:00 is outside 23->7');
    assert.equal(isQuietHours(quietHours, new Date(2024, 0, 1, 12, 0)), false, '12:00 is outside 23->7');
  });
});

describe('shouldSendEvent (pure)', () => {
  const baseConfig = (overrides = {}) => ({
    enabled: true,
    telegram: { botToken: 'FAKE:TOKEN', chatId: 'chat-1' },
    events: {},
    quietHours: { enabled: false, start: 23, end: 7 },
    ...overrides,
  });

  it('is false when notifications are disabled', () => {
    assert.equal(shouldSendEvent(baseConfig({ enabled: false }), 'buy_filled'), false);
  });

  it('is false when the bot token is missing', () => {
    const cfg = baseConfig({ telegram: { botToken: '', chatId: 'chat-1' } });
    assert.equal(shouldSendEvent(cfg, 'buy_filled'), false);
  });

  it('is false when the chat id is missing', () => {
    const cfg = baseConfig({ telegram: { botToken: 'FAKE:TOKEN', chatId: '' } });
    assert.equal(shouldSendEvent(cfg, 'buy_filled'), false);
  });

  it('an operator-disabled event stays suppressed even when it is in CRITICAL_EVENTS', () => {
    // Pins the check order: config.events[type] === false (checked first)
    // must win over the critical-event quiet-hours bypass (checked after).
    for (const eventType of CRITICAL_EVENTS) {
      const cfg = baseConfig({ events: { [eventType]: false } });
      assert.equal(shouldSendEvent(cfg, eventType), false, eventType);
    }
  });

  it('a non-critical event is suppressed during quiet hours', () => {
    const cfg = baseConfig({ quietHours: { enabled: true, start: 1, end: 5 } });
    assert.equal(shouldSendEvent(cfg, 'buy_filled', new Date(2024, 0, 1, 3, 0)), false);
  });

  it('every CRITICAL_EVENTS type bypasses quiet hours', () => {
    const cfg = baseConfig({ quietHours: { enabled: true, start: 1, end: 5 } });
    const now = new Date(2024, 0, 1, 3, 0);
    for (const eventType of CRITICAL_EVENTS) {
      assert.equal(shouldSendEvent(cfg, eventType, now), true, eventType);
    }
  });

  it('overnight quiet hours (23->7): non-critical blocked at 02:00, allowed at 12:00', () => {
    const cfg = baseConfig({ quietHours: { enabled: true, start: 23, end: 7 } });
    assert.equal(shouldSendEvent(cfg, 'buy_filled', new Date(2024, 0, 1, 2, 0)), false);
    assert.equal(shouldSendEvent(cfg, 'buy_filled', new Date(2024, 0, 1, 12, 0)), true);
  });
});

describe('TP notification switches cover celestial body events (issue #1031)', () => {
  const cfg = (events, quietHours = { enabled: false, start: 23, end: 7 }) => ({
    enabled: true,
    telegram: { botToken: 'FAKE:TOKEN', chatId: 'chat-1' },
    events,
    quietHours,
  });
  const ALIASES = [
    ['tp_filled', 'tp_filled'], ['body_tp_filled', 'tp_filled'],
    ['tp_placed', 'tp_placed'], ['body_tp_placed', 'tp_placed'],
  ];

  for (const [eventType, key] of ALIASES) {
    it(`${eventType} follows events.${key} (false suppresses, true permits)`, () => {
      assert.equal(resolveNotificationEventKey(eventType), key);
      assert.equal(shouldSendEvent(cfg({ [key]: false }), eventType), false);
      assert.equal(shouldSendEvent(cfg({ [key]: true }), eventType), true);
    });

    it(`${eventType} is still subject to quiet hours`, () => {
      const quiet = { enabled: true, start: 1, end: 5 };
      assert.equal(shouldSendEvent(cfg({ [key]: true }, quiet), eventType, new Date(2024, 0, 1, 3, 0)), false);
    });
  }

  it('default config (tp_placed=false) suppresses both placed variants and leaves filled on', () => {
    const events = { tp_placed: false, tp_filled: true };
    assert.equal(shouldSendEvent(cfg(events), 'tp_placed'), false);
    assert.equal(shouldSendEvent(cfg(events), 'body_tp_placed'), false);
    assert.equal(shouldSendEvent(cfg(events), 'body_tp_filled'), true);
  });

  it('unrelated and unknown event types resolve to themselves', () => {
    assert.equal(resolveNotificationEventKey('buy_filled'), 'buy_filled');
    assert.equal(resolveNotificationEventKey('constructor'), 'constructor');
    assert.equal(shouldSendEvent(cfg({ tp_filled: false }), 'body_buy_filled'), true);
  });
});

// issue #2619 — these emitted types had no switch, so they were always delivered.
describe('notification switches for the formerly unmutable events (issue #2619)', () => {
  const NEW_SWITCHES = [
    'api_key_denied', 'body_rollup',
    'tp_adjusted', 'size_adjusted', 'fund_draining', 'fund_reactivated', 'fund_closed',
  ];
  const cfg = (events) => ({
    enabled: true,
    telegram: { botToken: 'FAKE:TOKEN', chatId: 'chat-1' },
    events,
    quietHours: { enabled: false, start: 23, end: 7 },
  });

  for (const eventType of NEW_SWITCHES) {
    it(`${eventType} is on by default and its switch suppresses it`, () => {
      assert.equal(NOTIFICATION_DEFAULTS.events[eventType], true);
      assert.equal(shouldSendEvent(cfg({ ...NOTIFICATION_DEFAULTS.events }), eventType), true);
      assert.equal(shouldSendEvent(cfg({ ...NOTIFICATION_DEFAULTS.events, [eventType]: false }), eventType), false);
    });
  }

  it('only api_key_denied is critical: it passes quiet hours like safe_mode', () => {
    const quiet = { ...cfg({}), quietHours: { enabled: true, start: 1, end: 5 } };
    const night = new Date(2024, 0, 1, 3, 0);
    assert.equal(shouldSendEvent(quiet, 'api_key_denied', night), true);
    for (const eventType of NEW_SWITCHES.filter((type) => type !== 'api_key_denied')) {
      assert.equal(shouldSendEvent(quiet, eventType, night), false, eventType);
    }
  });

  it('a saved config without the new keys gets their defaults through the merge', () => {
    const merged = { ...NOTIFICATION_DEFAULTS.events, ...{ buy_filled: false } };
    for (const eventType of NEW_SWITCHES) assert.equal(merged[eventType], true);
  });

  it('aggressiveness_suggestion still needs an explicit opt-in, even for a partial config', () => {
    assert.equal(shouldSendEvent(cfg({}), 'aggressiveness_suggestion'), false);
    assert.equal(shouldSendEvent(cfg({ aggressiveness_suggestion: true }), 'aggressiveness_suggestion'), true);
  });

  it('aggressiveness_changed (an Auto-follow level change) is on by default, informational, and can be muted', () => {
    const entry = NOTIFICATION_EVENTS.find((event) => event.key === 'aggressiveness_changed');
    assert.deepEqual(
      { label: entry?.label, group: entry?.group, critical: entry?.critical === true, optIn: entry?.requiresOptIn === true },
      { label: 'Aggressiveness Changed Automatically', group: 'Informational', critical: false, optIn: false },
    );
    assert.equal(NOTIFICATION_DEFAULTS.events.aggressiveness_changed, true);
    assert.equal(shouldSendEvent(cfg({ ...NOTIFICATION_DEFAULTS.events }), 'aggressiveness_changed'), true);
    assert.equal(shouldSendEvent(cfg({ ...NOTIFICATION_DEFAULTS.events, aggressiveness_changed: false }), 'aggressiveness_changed'), false);
  });
});

describe('computeDailySummaryDelay (pure)', () => {
  it('is finite and positive for every hour 0-23, whether already passed or still ahead today', () => {
    const now = new Date(2024, 0, 1, 12, 0, 0, 0);
    for (let hour = 0; hour <= 23; hour++) {
      const delay = computeDailySummaryDelay(hour, now);
      assert.ok(Number.isFinite(delay), `hour ${hour}: not finite`);
      assert.ok(delay > 0, `hour ${hour}: not positive (${delay})`);
    }
  });

  it('target still ahead today rolls within the same day', () => {
    const now = new Date(2024, 0, 1, 9, 0, 0, 0);
    const delay = computeDailySummaryDelay(20, now); // 20:00 later today
    assert.equal(delay, 11 * 60 * 60 * 1000);
  });

  it('target already passed today rolls to tomorrow', () => {
    const now = new Date(2024, 0, 1, 9, 0, 0, 0);
    const delay = computeDailySummaryDelay(5, now); // 05:00 already passed
    assert.equal(delay, 20 * 60 * 60 * 1000);
  });

  describe('across a clock change (issue #3177)', () => {
    const HOUR = 60 * 60 * 1000;
    const zone = process.env.TZ;
    before(() => { process.env.TZ = 'America/New_York'; });
    after(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });
    const delayFrom = (hour, iso) => computeDailySummaryDelay(hour, new Date(iso)) / HOUR;

    it('keeps the wall-clock hour over a 23 h and a 25 h day', () => {
      assert.equal(delayFrom(20, '2026-03-07T20:00:00-05:00'), 23);
      assert.equal(delayFrom(20, '2026-10-31T20:00:00-04:00'), 25);
    });

    it('fires at 3:00 when 2:00 is skipped, then returns to 2:00 the next day', () => {
      assert.equal(delayFrom(2, '2026-03-07T02:00:00-05:00'), 24);
      assert.equal(delayFrom(2, '2026-03-08T03:00:00-04:00'), 23);
    });

    it('fires once when 1:00 happens twice', () => {
      assert.equal(delayFrom(1, '2026-11-01T01:00:00-04:00'), 25);
      assert.equal(delayFrom(1, '2026-11-01T01:00:00-05:00'), 24);
    });
  });
});

describe('createNotifier() integration (fs-mocked config, stubbed fetch)', () => {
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

  /** Capture every fetch call; resolve `ok:true` unless `respond` overrides it. */
  const stubFetch = (respond = async () => ({ ok: true, status: 200, statusText: 'OK', json: async () => ({}) })) => {
    originalFetch = global.fetch;
    const calls = [];
    global.fetch = fetchFixture(async (url, options) => {
      calls.push({ url, body: parseFixtureJson(options.body) });
      return respond();
    });
    return calls;
  };

  const emit = (type, message, exchange = 'coinbase') =>
    tradeEvents.emit('trade', { type, exchange, message, data: {}, timestamp: new Date().toISOString() });

  // Keep the five-second batching window away from the daily summary at 20:00.
  const enableBatchTimers = (t) => t.mock.timers.enable({
    apis: ['Date', 'setTimeout'],
    now: new Date(2024, 0, 1, 12).getTime(),
  });

  for (const success of [true, false]) {
    it(`announces queued and settled stats after a ${success ? 'successful' : 'failed'} delivery`, async (t) => {
      enableBatchTimers(t);
      setupFsMocks(RUNNING_CONFIG);
      stubFetch(async () => ({
        ok: success, status: success ? 200 : 400, statusText: 'Bad Request', json: async () => ({}),
      }));
      const updates = [];
      notifier = createNotifier({ onStatsChanged: () => updates.push(notifier.getStats()) });
      notifier.start();
      emit('buy_filled', 'queued');
      assert.ok(updates.some(s => s.queueDepth === 1 && s.sent === 0 && s.errors === 0));
      t.mock.timers.tick(RUNNING_CONFIG.rateLimitMs);
      await flushMicrotasks();
      await flushMicrotasks();
      assert.ok(updates.some(s => s.queueDepth === 0 && s.sent === (success ? 1 : 0) && s.errors === (success ? 0 : 1)));
    });
  }

  it('keeps trade messages held in quiet hours through a 300-match Sentinel poll (#3420)', async (t) => {
    // Loaded before the fs mocks below, which would block the module read.
    const { createSentinelService } = require('../src/sentinel/sentinel-service');
    /** @type {Array<Object>} */
    const items = Array.from({ length: 300 }, (_, i) => ({
      guid: `bulk-${i}`, title: `Selloff ${i}`, description: '', source: 'test',
      link: `https://example.com/bulk-${i}`, pubDate: new Date(2024, 0, 1, 12).toISOString(),
    }));
    const sentinel = createSentinelService(
      { to: () => ({ emit: () => {} }) },
      {
        readJSON: () => null,
        writeJSON: () => {},
        DATA_DIR: require('../src/config/paths').DATA_DIR,
        getSentinelConfig: () => ({
          enabled: true, pollIntervalMs: 60_000, feeds: [{ name: 'test', url: 'https://example.com/feed' }],
          keywords: { critical: [], warning: ['selloff'], info: [] }, aiClassification: { enabled: false },
        }),
        fetchAllFeeds: async () => items,
      },
    );
    enableBatchTimers(t); // noon, inside the quiet window below
    setupFsMocks({ ...RUNNING_CONFIG, quietHours: { enabled: true, start: 11, end: 13 } });
    stubFetch();
    notifier = createNotifier();
    notifier.start();
    for (let i = 0; i < 20; i++) emit('tp_filled', `take profit ${i}`);
    await sentinel.forcePoll();
    // 20 trade messages + 10 news alerts + 1 summary: far under the 200 cap, so none was dropped.
    assert.equal(notifier.getStats().queueDepth, 31);
  });

  /** Send one `error` event and return the text given to Telegram. */
  const sentError = async (t, message) => {
    enableBatchTimers(t);
    setupFsMocks(RUNNING_CONFIG);
    const calls = stubFetch();
    notifier = createNotifier();
    notifier.start();
    emit('error', message);
    t.mock.timers.tick(RUNNING_CONFIG.rateLimitMs);
    await flushMicrotasks();
    assert.equal(calls.length, 1);
    return calls[0].body.text;
  };

  for (const code of ['ENOSPC', 'EACCES']) {
    it(`shortens the data folder in an alert and keeps ${code} and the file name (#3724)`, async (t) => {
      const text = await sentError(t, `State save failed: ${code}: open '${DATA_DIR}/coinbase/BTC-USDC/regime-state.json.ab.tmp'`);
      assert.ok(text.includes(`${code}: open 'data/coinbase/BTC-USDC/regime-state.json.ab.tmp'`), text);
      assert.ok(!text.includes(DATA_DIR));
    });
  }

  it('shortens the install, temp and home folders, on whole path segments only (#3724)', async (t) => {
    const home = '/Users/al.(x)+';
    const tmp = os.tmpdir();
    mock.method(os, 'homedir', () => home);
    const text = await sentError(t, [
      `${APP_ROOT}/server.js`,
      `${tmp}/scratch`,
      `${home}/notes`,
      `cwd ${home}.`,
      `glob ${home}* or ${home}— or (${home}|x)`,
      `${home}ice/notes`,
      `${home}.bak/notes`,
      `${home}-old/notes`,
      `${home}/work${tmp}/a`,
    ].join('\n'));
    assert.deepEqual(text.split('\n').slice(1), [
      './server.js',
      'tmp/scratch',
      '~/notes',
      'cwd ~.',
      'glob ~* or ~— or (~|x)',
      `${home}ice/notes`,
      `${home}.bak/notes`,
      `${home}-old/notes`,
      `~/work${tmp}/a`,
    ].map(escapeTelegramMarkdown));
  });

  it('leaves a home folder of / alone (#3724)', async (t) => {
    mock.method(os, 'homedir', () => '/');
    assert.match(await sentError(t, 'open /etc/hosts'), /open \/etc\/hosts$/);
  });

  it('still sends the alert when the home folder cannot be resolved (#3724)', async (t) => {
    mock.method(os, 'homedir', () => { throw new Error('uv_os_homedir returned ENOENT'); });
    assert.match(await sentError(t, `open ${DATA_DIR}/config.json`), /open data\/config\.json$/);
  });

  it('multiple events inside one rateLimitMs window produce exactly one fetch call', (t) => {
    enableBatchTimers(t);
    setupFsMocks(RUNNING_CONFIG);
    const calls = stubFetch();
    notifier = createNotifier();
    notifier.start();

    emit('buy_filled', 'first');
    emit('tp_filled', 'second');
    emit('buy_filled', 'third');
    assert.equal(calls.length, 0, 'nothing sent before the rate-limit window elapses');

    t.mock.timers.tick(RUNNING_CONFIG.rateLimitMs);
    return flushMicrotasks().then(() => {
      assert.equal(calls.length, 1);
      assert.ok(calls[0].body.text.includes('first'));
      assert.ok(calls[0].body.text.includes('second'));
      assert.ok(calls[0].body.text.includes('third'));
    });
  });

  it('body_tp_placed / body_tp_filled producer events honor the TP switches end to end', (t) => {
    enableBatchTimers(t);
    setupFsMocks({ ...RUNNING_CONFIG, events: { tp_placed: false, tp_filled: true } });
    const calls = stubFetch();
    notifier = createNotifier();
    notifier.start();

    emit('body_tp_placed', 'BODY-PLACED-MARK');
    emit('body_tp_filled', 'BODY-FILLED-MARK');
    t.mock.timers.tick(RUNNING_CONFIG.rateLimitMs);
    return flushMicrotasks().then(() => {
      assert.equal(calls.length, 1);
      assert.ok(!calls[0].body.text.includes('BODY-PLACED-MARK'));
      assert.ok(calls[0].body.text.includes('BODY-FILLED-MARK'));
    });
  });

  it('body_tp_filled shows the TP emoji, and the fund pair when the event names one (issue #2619)', (t) => {
    enableBatchTimers(t);
    setupFsMocks(RUNNING_CONFIG);
    const calls = stubFetch();
    notifier = createNotifier();
    notifier.start();

    tradeEvents.emit('trade', {
      type: 'body_tp_filled', exchange: 'coinbase', message: 'TP-MARK', data: { pair: 'BTC-USDC' }, timestamp: new Date().toISOString(),
    });
    t.mock.timers.tick(RUNNING_CONFIG.rateLimitMs);
    return flushMicrotasks().then(() => {
      assert.equal(calls.length, 1);
      assert.ok(calls[0].body.text.startsWith('💰 *coinbase*'), calls[0].body.text);
      assert.ok(calls[0].body.text.includes('BTC'));
    });
  });

  it('sendTest reports success, and Telegram\'s error description on failure (issue #2619)', async () => {
    setupFsMocks(RUNNING_CONFIG);
    const calls = stubFetch(async () => ({ ok: true, status: 200, statusText: 'OK', json: async () => ({}) }));
    notifier = createNotifier();
    assert.deepEqual(await notifier.sendTest(), { success: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.chat_id, 'chat-1');
    assert.ok(calls[0].body.text.includes('Test notification'));

    global.fetch = fetchFixture(async () => ({
      ok: false, status: 400, statusText: 'Bad Request', json: async () => ({ description: 'Bad Request: chat not found' }),
    }));
    assert.deepEqual(await notifier.sendTest(), { success: false, error: 'Bad Request: chat not found' });

    global.fetch = async () => { throw new Error('socket hang up'); };
    assert.deepEqual(await notifier.sendTest(), { success: false, error: 'socket hang up' });
  });

  it('scrubs the bot token from Telegram failure text in its raw, encoded and URL forms (issue #3596)', async () => {
    const token = '123456:ABC/def+ghi-xyz';
    const encoded = encodeURIComponent(token);
    const urlForm = encoded.replace('%3A', ':');
    setupFsMocks({ ...RUNNING_CONFIG, telegram: { botToken: token, chatId: 'chat-1' } });
    notifier = createNotifier();

    global.fetch = fetchFixture(async () => ({
      ok: false,
      status: 401,
      statusText: 'Unauthorized',
      json: async () => ({ description: `Unauthorized: ${token} | ${encoded} | bot${urlForm}` }),
    }));
    const rejected = await notifier.sendTest();
    assert.equal(rejected.success, false);
    for (const form of [token, encoded, urlForm]) assert.ok(!rejected.error.includes(form), rejected.error);

    global.fetch = async () => { throw new Error(`connect failed for https://api.telegram.org/bot${urlForm}/sendMessage`); };
    const thrown = await notifier.sendTest();
    assert.equal(thrown.success, false);
    for (const form of [token, encoded, urlForm]) assert.ok(!thrown.error.includes(form), thrown.error);
    assert.match(thrown.error, /connect failed for/);
  });

  it('uses draft Telegram settings for one test and leaves the saved test destination intact', async () => {
    setupFsMocks(RUNNING_CONFIG);
    const calls = stubFetch();
    notifier = createNotifier();

    assert.deepEqual(await notifier.sendTest({ botToken: '123:fixture-other-token', chatId: 'draft-chat' }), { success: true });
    assert.deepEqual(await notifier.sendTest({ chatId: 'draft-chat-2' }), { success: true });
    assert.deepEqual(await notifier.sendTest(), { success: true });
    assert.match(calls[0].url, /bot123:fixture-other-token\/sendMessage$/);
    assert.equal(calls[1].url, calls[2].url);
    assert.deepEqual(calls.map(call => call.body.chat_id), ['draft-chat', 'draft-chat-2', 'chat-1']);
  });

  // issue #2493 — the Sentinel producer previously wrapped its headline in
  // Markdown bold markers, which the flood-style event escape rendered as
  // literal \*NEWS ALERT\* on Telegram. The marker-free headline must survive
  // the notifier's Markdown path unchanged.
  it('a sentinel_critical event sends text containing NEWS ALERT with no asterisks', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    setupFsMocks(RUNNING_CONFIG);
    const calls = stubFetch();
    notifier = createNotifier();
    notifier.start();

    // Message as the fixed Sentinel producer emits it: no Markdown markers.
    emit('sentinel_critical', 'NEWS ALERT\nSome headline\nSome summary\nAction: reduce risk', 'sentinel');
    t.mock.timers.tick(RUNNING_CONFIG.rateLimitMs);
    return flushMicrotasks().then(() => {
      assert.equal(calls.length, 1);
      const text = calls[0].body.text;
      const idx = text.indexOf('NEWS ALERT');
      assert.ok(idx >= 0, `sent text must contain NEWS ALERT: ${text}`);
      const message = text.slice(idx);
      assert.ok(!message.includes('*'), `message must not carry asterisks: ${message}`);
    });
  });

  it('a batch exceeding MAX_MESSAGE_LENGTH splits into multiple sequential fetch calls without dropping messages', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    setupFsMocks(RUNNING_CONFIG);
    const calls = stubFetch();
    notifier = createNotifier();
    notifier.start();

    // Each message alone is well under MAX_MESSAGE_LENGTH, but any two
    // combined exceed it, forcing flushQueue to split into three batches.
    emit('buy_filled', `${'a'.repeat(3000)}-MARK1`);
    emit('buy_filled', `${'b'.repeat(3000)}-MARK2`);
    emit('buy_filled', `${'c'.repeat(3000)}-MARK3`);

    t.mock.timers.tick(RUNNING_CONFIG.rateLimitMs);
    return flushMicrotasks().then(async () => {
      // sendTelegram calls chain sequentially (reduce over a promise chain);
      // give any remaining links in the chain a chance to settle.
      await flushMicrotasks();
      assert.equal(calls.length, 3);
      for (const call of calls) assert.ok(call.body.text.length <= MAX_MESSAGE_LENGTH);
      const combined = calls.map(c => c.body.text).join('\n');
      assert.ok(combined.includes('MARK1'));
      assert.ok(combined.includes('MARK2'));
      assert.ok(combined.includes('MARK3'));
    });
  });

  it('sendTelegram: a non-2xx response increments errors/dailyErrors, not sent', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    setupFsMocks(RUNNING_CONFIG);
    stubFetch(async () => ({ ok: false, status: 400, statusText: 'Bad Request', json: async () => ({ description: 'bad' }) }));
    notifier = createNotifier();
    notifier.start();

    emit('buy_filled', 'oops');
    t.mock.timers.tick(RUNNING_CONFIG.rateLimitMs);
    return flushMicrotasks().then(() => {
      const stats = notifier.getStats();
      assert.equal(stats.sent, 0);
      assert.equal(stats.errors, 1);
    });
  });

  it('sendTelegram: a rejected fetch is caught and counted, not left as an unhandled rejection', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    setupFsMocks(RUNNING_CONFIG);
    originalFetch = global.fetch;
    global.fetch = async () => { throw new Error('network down'); };
    notifier = createNotifier({ sleep: async () => {} });
    notifier.start();

    let unhandled = null;
    const onUnhandled = (err) => { unhandled = err; };
    process.on('unhandledRejection', onUnhandled);
    t.after(() => process.removeListener('unhandledRejection', onUnhandled));

    emit('buy_filled', 'oops');
    t.mock.timers.tick(RUNNING_CONFIG.rateLimitMs);
    for (let i = 0; i < 6; i++) await flushMicrotasks();

    const stats = notifier.getStats();
    assert.equal(stats.sent, 0);
    assert.equal(stats.errors, 1, 'counted once per dropped batch, after the retries are exhausted');
    assert.equal(unhandled, null);
  });

  describe('Telegram send retry', () => {
    const response = (status, body = {}) => ({
      ok: status >= 200 && status < 300, status, statusText: `HTTP ${status}`, json: async () => body,
    });

    /** Notifier with a recorded, instant sleep, and a fetch that plays back `statuses` in order. */
    const setup = (t, steps) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      setupFsMocks(RUNNING_CONFIG);
      const sleeps = [];
      let i = 0;
      const calls = stubFetch(async () => {
        const step = steps[Math.min(i++, steps.length - 1)];
        if (step instanceof Error) throw step;
        return step;
      });
      notifier = createNotifier({ sleep: async (ms) => { sleeps.push(ms); } });
      notifier.start();
      return { calls, sleeps };
    };

    it('retries a thrown fetch and delivers the batch on the next attempt', async (t) => {
      const { calls, sleeps } = setup(t, [new Error('network down'), response(200)]);
      emit('buy_filled', 'fatal fault');
      t.mock.timers.tick(RUNNING_CONFIG.rateLimitMs);
      assert.equal(await notifier.flush(), true, 'flush() waits for the retry');

      assert.equal(calls.length, 2);
      assert.equal(calls[1].body.text, calls[0].body.text, 'the same batch is resent');
      assert.deepEqual(sleeps, [1000]);
      const stats = notifier.getStats();
      assert.equal(stats.sent, 1);
      assert.equal(stats.errors, 0);
    });

    it('passes an AbortSignal and retries when Telegram fetch rejects with TimeoutError', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      setupFsMocks(RUNNING_CONFIG);
      const sleeps = [];
      const signals = [];
      let attempt = 0;
      originalFetch = global.fetch;
      global.fetch = fetchFixture(async (_url, options) => {
        signals.push(options.signal);
        if (attempt++ === 0) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        return response(200);
      });
      notifier = createNotifier({ sleep: async (ms) => { sleeps.push(ms); } });
      notifier.start();

      emit('buy_filled', 'timed out once');
      t.mock.timers.tick(RUNNING_CONFIG.rateLimitMs);
      assert.equal(await notifier.flush(), true);

      assert.equal(signals.length, 2);
      for (const signal of signals) {
        assert.ok(signal instanceof AbortSignal);
        assert.equal(signal.aborted, false);
      }
      assert.deepEqual(sleeps, [1000]);
      const stats = notifier.getStats();
      assert.equal(stats.sent, 1);
      assert.equal(stats.errors, 0);
    });

    it('honors Telegram retry_after on a 429, capped at 30s', async (t) => {
      const { calls, sleeps } = setup(t, [
        response(429, { description: 'Too Many Requests', parameters: { retry_after: 7 } }),
        response(429, { description: 'Too Many Requests', parameters: { retry_after: 120 } }),
        response(200),
      ]);
      emit('buy_filled', 'burst');
      t.mock.timers.tick(RUNNING_CONFIG.rateLimitMs);
      assert.equal(await notifier.flush(), true);

      assert.equal(calls.length, 3);
      assert.deepEqual(sleeps, [7000, 30000]);
    });

    it('retries a 5xx, then gives up after the retry budget and counts one error', async (t) => {
      const { calls, sleeps } = setup(t, [response(502, { description: 'Bad Gateway' })]);
      emit('buy_filled', 'doomed');
      t.mock.timers.tick(RUNNING_CONFIG.rateLimitMs);
      assert.equal(await notifier.flush(), false);

      assert.equal(calls.length, 4, 'first attempt plus three retries');
      assert.deepEqual(sleeps, [1000, 2000, 4000], 'exponential backoff');
      const stats = notifier.getStats();
      assert.equal(stats.sent, 0);
      assert.equal(stats.errors, 1);
    });

    it('a critical alert (safe_mode) hit by a transient outage is retried until Telegram recovers, not dropped', async (t) => {
      const { calls, sleeps } = setup(t, [
        response(503, { description: 'Service Unavailable' }),
        new Error('socket hang up'),
        response(200),
      ]);
      emit('safe_mode', 'circuit breaker tripped');
      t.mock.timers.tick(RUNNING_CONFIG.rateLimitMs);
      assert.equal(await notifier.flush(), true);

      assert.equal(calls.length, 3);
      assert.ok(calls.every(c => c.body.text === calls[0].body.text), 'the same alert text is resent on every attempt');
      assert.ok(calls[2].body.text.includes('circuit breaker tripped'));
      assert.deepEqual(sleeps, [1000, 2000]);
      const stats = notifier.getStats();
      assert.equal(stats.sent, 1);
      assert.equal(stats.errors, 0);
    });

    it('does not retry a non-retryable 4xx', async (t) => {
      const { calls, sleeps } = setup(t, [response(401, { description: 'Unauthorized' })]);
      emit('buy_filled', 'bad token');
      t.mock.timers.tick(RUNNING_CONFIG.rateLimitMs);
      assert.equal(await notifier.flush(), false);

      assert.equal(calls.length, 1);
      assert.deepEqual(sleeps, []);
      assert.equal(notifier.getStats().errors, 1);
    });

    it('delivers batches in enqueue order even while an earlier batch is sleeping between retries', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      setupFsMocks(RUNNING_CONFIG);
      const releaseSleep = [];
      let first = true;
      const calls = stubFetch(async () => {
        if (first) { first = false; return response(502, { description: 'Bad Gateway' }); }
        return response(200);
      });
      notifier = createNotifier({ sleep: () => { const { promise, resolve } = Promise.withResolvers(); releaseSleep.push(resolve); return promise; } });
      notifier.start();

      emit('buy_filled', 'batch A');
      t.mock.timers.tick(RUNNING_CONFIG.rateLimitMs);
      await flushMicrotasks();
      assert.equal(calls.length, 1);
      assert.equal(releaseSleep.length, 1, 'batch A is sleeping before its retry');

      emit('buy_filled', 'batch B');
      t.mock.timers.tick(RUNNING_CONFIG.rateLimitMs);
      await flushMicrotasks();
      assert.equal(calls.length, 1, 'batch B must not overtake the retrying batch A');
      assert.equal(notifier.getStats().queueDepth, 2, 'A in flight plus B still queued');

      releaseSleep[0]();
      await flushMicrotasks();
      assert.equal(await notifier.flush(), true);
      assert.deepEqual(calls.map(c => /batch ([AB])/.exec(c.body.text)[1]), ['A', 'A', 'B']);
    });

    it('keeps one flush in flight and a capped queue during an outage, then delivers the newest alert once', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      setupFsMocks(RUNNING_CONFIG);
      let down = true;
      const calls = stubFetch(async () => (down ? response(502, { description: 'Bad Gateway' }) : response(200)));
      const releaseSleep = [];
      notifier = createNotifier({ sleep: () => { const { promise, resolve } = Promise.withResolvers(); releaseSleep.push(resolve); return promise; } });
      notifier.start();

      let maxQueue = 0;
      for (let i = 0; i < 50; i++) {
        emit('buy_filled', `event ${i}`);
        if (i % 2 === 1) {
          t.mock.timers.tick(RUNNING_CONFIG.rateLimitMs);
          await flushMicrotasks();
        }
        maxQueue = Math.max(maxQueue, notifier.getStats().queueDepth);
      }
      assert.equal(calls.length, 1, 'only the first batch is on the tail; later flushes wait in the queue');
      assert.ok(maxQueue <= 200);
      assert.equal(notifier.getStats().queueDepth, 50, 'queueDepth reports the real backlog');

      // Cap enforcement
      for (let i = 0; i < 260; i++) emit('buy_filled', `flood ${i}`);
      assert.equal(notifier.getStats().queueDepth, 2 + 200, 'in-flight batch (2) plus the capped queue');

      // Telegram recovers; the stuck batch retries, then the next interval flushes the queue
      down = false;
      emit('fatal_error', 'NEWEST CRITICAL');
      while (releaseSleep.length) releaseSleep.shift()();
      await flushMicrotasks();
      t.mock.timers.tick(RUNNING_CONFIG.rateLimitMs);
      await flushMicrotasks();
      const texts = calls.map((c) => c.body.text);
      const last = texts[texts.length - 1];
      assert.ok(last.includes('NEWEST CRITICAL'));
      assert.equal(texts.filter((x) => x.includes('older notifications were dropped')).length, 1);
      assert.ok(!texts.some((x) => x.includes('flood 0\n') || x.endsWith('flood 0')), 'oldest flood messages were dropped');
    });

    it('flush() sends its batch immediately instead of queueing behind a batch that is sleeping between retries', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      setupFsMocks(RUNNING_CONFIG);
      const releaseSleep = [];
      let first = true;
      const calls = stubFetch(async () => {
        if (first) { first = false; return response(502, { description: 'Bad Gateway' }); }
        return response(200);
      });
      notifier = createNotifier({ sleep: () => { const { promise, resolve } = Promise.withResolvers(); releaseSleep.push(resolve); return promise; } });
      notifier.start();

      emit('buy_filled', 'batch A');
      t.mock.timers.tick(RUNNING_CONFIG.rateLimitMs);
      await flushMicrotasks();
      assert.equal(releaseSleep.length, 1, 'batch A is sleeping before its retry');

      // The process-guard path: a fatal-fault alert is flushed while A is still backing off
      emit('fatal_error', 'fatal fault');
      const fatalFlush = notifier.flush();
      await flushMicrotasks();
      assert.equal(calls.length, 2, 'the urgent batch is sent without waiting for A');
      assert.ok(calls[1].body.text.includes('fatal fault'));

      releaseSleep[0]();
      assert.equal(await fatalFlush, true);
    });

    it('stop() during a retry sleep abandons the retry and resolves promptly', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      setupFsMocks(RUNNING_CONFIG);
      const calls = stubFetch(async () => response(429, { description: 'Too Many Requests', parameters: { retry_after: 30 } }));
      // A sleep that never finishes on its own: only stop() can end the wait.
      notifier = createNotifier({ sleep: () => new Promise(() => {}) });
      notifier.start();

      emit('buy_filled', 'outage');
      t.mock.timers.tick(RUNNING_CONFIG.rateLimitMs);
      await flushMicrotasks();
      assert.equal(calls.length, 1, 'first attempt failed and the retry is sleeping');

      assert.equal(await notifier.stop(), false);
      assert.equal(calls.length, 1, 'no further attempt is made after stop');
      assert.equal(notifier.getStats().errors, 1);
    });

    it('stop() enforces an overall drain deadline when an attempt hangs', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      setupFsMocks(RUNNING_CONFIG);
      const hung = [];
      stubFetch(() => { const { promise, resolve } = Promise.withResolvers(); hung.push(resolve); return promise; });
      notifier = createNotifier();
      notifier.start();

      emit('buy_filled', 'hung');
      t.mock.timers.tick(RUNNING_CONFIG.rateLimitMs);
      await flushMicrotasks();

      const drain = notifier.stop();
      let stopped = false;
      drain.then(() => { stopped = true; });
      t.mock.timers.tick(9_000);
      await flushMicrotasks();
      assert.equal(stopped, false);
      t.mock.timers.tick(1_000);
      assert.equal(await drain, false);

      // Let the abandoned attempt finish so teardown's own stop() can drain.
      for (const release of hung) release({ ok: true, json: async () => ({}) });
      await flushMicrotasks();
    });

    it('resends a Markdown parse rejection once as plain text', async (t) => {
      const { calls, sleeps } = setup(t, [
        response(400, { description: "Bad Request: can't parse entities: Can't find end of the entity" }),
        response(200),
      ]);
      emit('buy_filled', 'usdc_cap_exceeded');
      t.mock.timers.tick(RUNNING_CONFIG.rateLimitMs);
      assert.equal(await notifier.flush(), true);

      assert.equal(calls.length, 2);
      assert.equal(calls[0].body.parse_mode, 'Markdown');
      assert.equal(calls[0].body.text.includes('usdc\\_cap\\_exceeded'), true, 'first attempt carries the Markdown escapes');
      assert.equal(calls[1].body.parse_mode, undefined);
      assert.ok(calls[1].body.text.includes('usdc_cap_exceeded'));
      assert.ok(!calls[1].body.text.includes('\\'), 'escapes are dropped for the plain-text resend');
      assert.deepEqual(sleeps, [], 'no backoff for the plain-text resend');
      assert.equal(notifier.getStats().sent, 1);
    });
  });

  it('stop() flushes the pending queue instead of dropping it', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    setupFsMocks(RUNNING_CONFIG);
    const calls = stubFetch();
    notifier = createNotifier();
    notifier.start();

    emit('buy_filled', 'pending message');
    assert.equal(calls.length, 0, 'still queued, rate-limit timer has not fired yet');

    notifier.stop();
    return flushMicrotasks().then(() => {
      assert.equal(calls.length, 1, 'stop() flushed the queued message');
      assert.ok(calls[0].body.text.includes('pending message'));
      assert.equal(notifier.getStats().queueDepth, 0);
    });
  });

  it('stop() drains an already sending multi-batch flush plus newly queued messages', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    setupFsMocks(RUNNING_CONFIG);
    const completions = [];
    const calls = stubFetch(() => { const { promise, resolve } = Promise.withResolvers(); completions.push(() => resolve(Response.json({}))); return promise; });
    notifier = createNotifier();
    notifier.start();
    emit('buy_filled', 'a'.repeat(2500));
    emit('buy_filled', 'b'.repeat(2500));
    t.mock.timers.tick(RUNNING_CONFIG.rateLimitMs);
    await flushMicrotasks();
    assert.equal(calls.length, 1);
    emit('buy_filled', 'queued during the first send');
    const drain = notifier.stop();
    assert.equal(notifier.stop(), drain);
    let stopped = false;
    drain.then(() => { stopped = true; });
    await flushMicrotasks();
    assert.equal(calls.length, 1, 'sends are serialized: the newly queued batch waits behind the in-flight one');
    assert.equal(stopped, false);
    completions.shift()();
    await flushMicrotasks();
    assert.equal(calls.length, 2, 'the prior flush still owns its second batch, which goes out next');
    assert.ok(calls[1].body.text.includes('b'.repeat(100)));
    completions.shift()();
    await flushMicrotasks();
    assert.equal(calls.length, 3, 'the batch queued during the first send goes out last');
    assert.ok(calls[2].body.text.includes('queued during the first send'));
    assert.equal(stopped, false);
    completions.shift()();
    assert.equal(await drain, true);
    assert.equal(stopped, true);
  });

  it('stop() waits for an already sending test notification', async () => {
    setupFsMocks(RUNNING_CONFIG);
    let complete;
    stubFetch(() => { const { promise, resolve } = Promise.withResolvers(); complete = () => resolve(Response.json({})); return promise; });
    notifier = createNotifier();
    await notifier.stop(); // Settings may have disabled it before the test send.
    const sending = notifier.sendTest();
    let stopped = false;
    const drain = notifier.stop().then(() => { stopped = true; });
    await flushMicrotasks();
    assert.equal(stopped, false);
    complete();
    await sending;
    await drain;
    assert.equal(stopped, true);
  });

  it('stop() removes the tradeEvents listener so a later emit produces no fetch', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    setupFsMocks(RUNNING_CONFIG);
    const calls = stubFetch();
    notifier = createNotifier();
    notifier.start();
    notifier.stop();

    emit('buy_filled', 'after stop');
    t.mock.timers.tick(RUNNING_CONFIG.rateLimitMs);
    return flushMicrotasks().then(() => {
      assert.equal(calls.length, 0);
      assert.equal(notifier.getStats().isRunning, false);
    });
  });

  // issue #3093 — quiet hours hold non-critical events instead of dropping them.
  const QUIET_CONFIG = { ...RUNNING_CONFIG, quietHours: { enabled: true, start: 23, end: 7 } };
  const enableNightTimers = (t) => t.mock.timers.enable({
    apis: ['Date', 'setTimeout'],
    now: new Date(2024, 0, 2, 2).getTime(),
  });
  const HOUR_MS = 60 * 60 * 1000;
  /** Let reads of the saved notifier state reach the disposable test data dir. */
  const keepStateFileReal = () => {
    const { existsSync, readFileSync } = fs; // the config mocks
    mock.method(fs, 'existsSync', (file) => (file === STATE_FILE ? realExistsSync : existsSync)(file));
    mock.method(fs, 'readFileSync', (file, ...rest) => (file === STATE_FILE ? realReadFileSync : readFileSync)(file, ...rest));
  };

  it('delivers quiet-hours events in one digest when the window ends; critical events go at once', async (t) => {
    enableNightTimers(t);
    setupFsMocks(QUIET_CONFIG);
    const calls = stubFetch();
    notifier = createNotifier();
    notifier.start();

    emit('buy_filled', 'HELD-ONE');
    emit('tp_filled', 'HELD-TWO');
    emit('fatal_error', 'URGENT');
    t.mock.timers.tick(RUNNING_CONFIG.rateLimitMs);
    await flushMicrotasks();
    assert.equal(calls.length, 1);
    assert.match(calls[0].body.text, /URGENT/);
    assert.doesNotMatch(calls[0].body.text, /HELD/);
    assert.equal(notifier.getStats().queueDepth, 2);

    t.mock.timers.tick(5 * HOUR_MS);
    await flushMicrotasks();
    assert.equal(calls.length, 2);
    assert.match(calls[1].body.text, /Quiet hours digest \(2\)[\s\S]*HELD-ONE[\s\S]*HELD-TWO/);
    assert.equal(notifier.getStats().queueDepth, 0);
  });

  it('shortens local folders in messages held in quiet hours, on disk and in the digest (#3724)', async (t) => {
    enableNightTimers(t);
    setupFsMocks(QUIET_CONFIG);
    keepStateFileReal();
    const calls = stubFetch();
    notifier = createNotifier();
    notifier.start();
    emit('buy_filled', `Could not read '${DATA_DIR}/coinbase/BTC-USDC/fills.json'`);

    await flushNotifierState();
    const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')).held[0].text;
    assert.match(saved, /'data\/coinbase\/BTC-USDC\/fills\.json'/);
    assert.ok(!saved.includes(DATA_DIR));

    t.mock.timers.tick(5 * HOUR_MS);
    await flushMicrotasks();
    assert.match(calls[0].body.text, /'data\/coinbase\/BTC-USDC\/fills\.json'/);
    assert.ok(!calls[0].body.text.includes(DATA_DIR));
  });

  it('caps held events at 200 and reports how many were dropped', async (t) => {
    enableNightTimers(t);
    setupFsMocks(QUIET_CONFIG);
    const calls = stubFetch();
    notifier = createNotifier();
    notifier.start();

    for (let i = 0; i < 205; i++) emit('buy_filled', `held ${i};`);
    t.mock.timers.tick(5 * HOUR_MS);
    for (let i = 0; i < 20; i++) await flushMicrotasks();

    const text = calls.map((call) => call.body.text).join('\n');
    assert.match(text, /5 older notifications were dropped during quiet hours/);
    assert.doesNotMatch(text, /held 4;/);
    assert.match(text, /held 204;/);
  });

  it('keeps held events across a restart, and discards them when notifications are switched off', async (t) => {
    enableNightTimers(t);
    setupFsMocks(QUIET_CONFIG);
    keepStateFileReal();
    const calls = stubFetch();
    notifier = createNotifier();
    notifier.start();
    emit('buy_filled', 'BEFORE-RESTART');
    await notifier.stop();
    assert.equal(calls.length, 0, 'a restart at night sends nothing');

    notifier = createNotifier();
    notifier.start();
    t.mock.timers.tick(5 * HOUR_MS);
    await flushMicrotasks();
    assert.equal(calls.length, 1);
    assert.match(calls[0].body.text, /BEFORE-RESTART/);

    t.mock.timers.tick(19 * HOUR_MS); // back to 02:00
    await flushMicrotasks();
    calls.length = 0;
    emit('buy_filled', 'SWITCHED-OFF');
    setupFsMocks({ ...QUIET_CONFIG, enabled: false });
    keepStateFileReal();
    notifier.updateConfig();
    await flushNotifierState();
    assert.deepEqual(JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')).held, []);
    assert.equal(notifier.getStats().queueDepth, 0);
  });

  // issue #3725 — clearing the Telegram credentials with notifications left on.
  for (const field of ['botToken', 'chatId']) {
    it(`discards held events and sends nothing once ${field} is cleared, until it is saved again (#3725)`, async (t) => {
      enableNightTimers(t);
      setupFsMocks(QUIET_CONFIG);
      keepStateFileReal();
      const calls = stubFetch();
      notifier = createNotifier();
      notifier.start();
      emit('buy_filled', 'HELD-BEFORE-CLEAR');

      // Quiet hours are over too, so a notifier still running would send the digest now.
      setupFsMocks({ ...RUNNING_CONFIG, telegram: { ...RUNNING_CONFIG.telegram, [field]: '' } });
      keepStateFileReal();
      notifier.updateConfig();
      await notifier.stop();
      assert.equal(calls.length, 0);
      assert.equal(notifier.getStats().isRunning, false);
      assert.deepEqual(JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')).held, []);

      setupFsMocks(RUNNING_CONFIG);
      keepStateFileReal();
      notifier.updateConfig();
      emit('buy_filled', 'AFTER-SAVE');
      t.mock.timers.tick(RUNNING_CONFIG.rateLimitMs);
      await flushMicrotasks();
      assert.equal(calls.length, 1);
      assert.match(calls[0].body.text, /AFTER-SAVE/);
      assert.doesNotMatch(calls[0].body.text, /HELD-BEFORE-CLEAR/);
    });
  }

  it('makes no further request for a digest in flight or a queued event when the credentials are cleared (#3725)', async (t) => {
    enableNightTimers(t);
    setupFsMocks(QUIET_CONFIG);
    // Only the first request hangs, so an unwanted later one fails the count instead of the run.
    const first = Promise.withResolvers();
    let requests = 0;
    const calls = stubFetch(() => (requests++ === 0 ? first.promise : Promise.resolve(Response.json({}))));
    notifier = createNotifier();
    notifier.start();
    emit('buy_filled', 'a'.repeat(2500));
    emit('buy_filled', 'b'.repeat(2500));
    t.mock.timers.tick(5 * HOUR_MS);
    await flushMicrotasks();
    assert.equal(calls.length, 1, 'the first digest batch is in flight');
    emit('buy_filled', 'QUEUED');

    setupFsMocks({ ...RUNNING_CONFIG, telegram: { botToken: '', chatId: '' } });
    notifier.updateConfig();
    first.resolve(Response.json({}));
    await notifier.stop();
    assert.equal(calls.length, 1);
    assert.equal(notifier.getStats().queueDepth, 0);
  });

  it('keeps the digest until Telegram accepts it', async (t) => {
    enableNightTimers(t);
    setupFsMocks(QUIET_CONFIG);
    keepStateFileReal();
    let down = true;
    const calls = stubFetch(async () => (down
      ? { ok: false, status: 400, statusText: 'Bad Request', json: async () => ({}) }
      : { ok: true, status: 200, statusText: 'OK', json: async () => ({}) }));
    const saved = async () => {
      await flushNotifierState();
      return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')).held.map((entry) => entry.text);
    };
    notifier = createNotifier();
    notifier.start();
    emit('buy_filled', 'RETRIED');

    t.mock.timers.tick(5 * HOUR_MS);
    for (let i = 0; i < 5; i++) await flushMicrotasks();
    assert.equal(calls.length, 1);
    assert.equal((await saved()).length, 1);

    emit('buy_filled', 'live');
    for (let i = 0; i < 5; i++) await flushMicrotasks();
    assert.equal(calls.length, 1, 'a trade event does not hurry the retry');

    down = false;
    t.mock.timers.tick(5 * 60 * 1000);
    for (let i = 0; i < 5; i++) await flushMicrotasks();
    const texts = calls.slice(1).map((call) => call.body.text);
    assert.equal(texts.filter((text) => text.includes('RETRIED')).length, 1);
    assert.deepEqual(await saved(), []);
  });

  it('coalesces a burst of quiet-hours holds into fewer disk writes and flushes final state on stop', async (t) => {
    enableNightTimers(t);
    setupFsMocks(QUIET_CONFIG);
    keepStateFileReal();
    stubFetch();

    let stateWrites = 0;
    const realRename = fs.promises.rename;
    mock.method(fs.promises, 'rename', async (oldPath, newPath) => {
      if (newPath === STATE_FILE) stateWrites += 1;
      return realRename.call(fs.promises, oldPath, newPath);
    });

    notifier = createNotifier();
    notifier.start();

    const burstCount = 210;
    for (let i = 0; i < burstCount; i += 1) emit('buy_filled', `BURST-${i}`);
    await notifier.stop();

    assert.ok(stateWrites >= 1, 'at least one durable write persisted the burst');
    assert.ok(stateWrites < burstCount, `expected coalesced writes (< ${burstCount}), got ${stateWrites}`);

    const persisted = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    assert.equal(persisted.held.length, 200);
    assert.equal(persisted.heldDropped, 10);
    assert.match(persisted.held[0].text, /BURST-10/);
    assert.match(persisted.held[199].text, /BURST-209/);

    // Verify a cold restart reloads the persisted snapshot from disk.
    resetNotifierStateCache();
    notifier = createNotifier();
    notifier.start();
    assert.equal(notifier.getStats().queueDepth, 200);
  });

  it('clones the held array when updating cached notifier state so later holds do not mutate snapshots', async (t) => {
    enableNightTimers(t);
    setupFsMocks(QUIET_CONFIG);
    keepStateFileReal();
    stubFetch();

    notifier = createNotifier();
    notifier.start();

    emit('buy_filled', 'FIRST');
    const firstSnapshot = readNotifierState().held;
    assert.equal(firstSnapshot.length, 1);

    emit('buy_filled', 'SECOND');
    const secondSnapshot = readNotifierState().held;
    assert.notEqual(secondSnapshot, firstSnapshot);
    assert.equal(firstSnapshot.length, 1, 'prior snapshot must not be mutated by later holds');
    assert.equal(secondSnapshot.length, 2);
  });

  it('handles async disk write errors during quiet-hours hold without crashing stop()', async (t) => {
    enableNightTimers(t);
    setupFsMocks(QUIET_CONFIG);
    keepStateFileReal();
    stubFetch();

    mock.method(fs.promises, 'open', async (filePath, ...rest) => {
      if (String(filePath).startsWith(STATE_FILE)) {
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      }
      throw new Error(`unexpected open: ${filePath} (${rest.length})`);
    });

    notifier = createNotifier();
    notifier.start();
    emit('buy_filled', 'DISK-FULL');

    const stopped = await notifier.stop();
    assert.equal(stopped, true);
  });

  it('releases held events when quiet hours are switched off', async (t) => {
    enableNightTimers(t);
    setupFsMocks(QUIET_CONFIG);
    const calls = stubFetch();
    notifier = createNotifier();
    notifier.start();
    emit('buy_filled', 'RELEASED');
    setupFsMocks(RUNNING_CONFIG);
    notifier.updateConfig();
    await flushMicrotasks();
    assert.equal(calls.length, 1);
    assert.match(calls[0].body.text, /RELEASED/);
  });

  it('sends one daily summary when its timer fires early, and one when it fires late (issue #3177)', async (t) => {
    const due = new Date(2024, 0, 1, 20).getTime();
    t.mock.timers.enable({ apis: ['Date'], now: due - 60_000 });
    setupFsMocks(RUNNING_CONFIG);
    const calls = stubFetch();
    // Capture the summary timer alone; sends keep their real timeouts.
    let timer;
    const realSetTimeout = global.setTimeout;
    mock.method(global, 'setTimeout', (fn, delay, ...args) => {
      const inSchedule = String(new Error().stack).includes('scheduleDailySummary');
      if (!inSchedule) return realSetTimeout(fn, delay, ...args);
      timer = { fn, delay };
      return undefined;
    });
    const fireAt = async (at) => {
      t.mock.timers.setTime(at);
      timer.fn();
      for (let i = 0; i < 5; i += 1) await flushMicrotasks();
    };
    notifier = createNotifier();
    notifier.start();

    await fireAt(due - 40);
    assert.equal(calls.length, 0, 'an early timer sends nothing');
    assert.equal(timer.delay, 40, 'and waits out the rest');
    await fireAt(due);
    assert.equal(calls.length, 1);
    assert.equal(timer.delay, 24 * 60 * 60 * 1000);

    // Asleep over the second day's hour: one summary on waking, then the normal hour.
    await fireAt(due + 27 * 60 * 60 * 1000);
    assert.equal(calls.length, 2);
    assert.equal(timer.delay, 21 * 60 * 60 * 1000);
  });

  it('updateConfig reschedules the daily summary when a changed dailySummaryHour takes effect while running', (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date(2024, 0, 1, 8, 0, 0, 0).getTime() });
    setupFsMocks({ ...RUNNING_CONFIG, dailySummaryHour: 10 }); // 2h out at 08:00
    const calls = stubFetch();
    notifier = createNotifier();
    notifier.start();

    // Move the scheduled hour closer (08:00 -> 09:00 target = 1h out) and
    // notify the running notifier. Without the reschedule fix, the original
    // timer (fired at the 2h mark) would still be pending at the 1h mark.
    setupFsMocks({ ...RUNNING_CONFIG, dailySummaryHour: 9 });
    notifier.updateConfig();

    t.mock.timers.tick(60 * 60 * 1000); // advance exactly 1h
    return flushMicrotasks().then(() => {
      assert.equal(calls.length, 1, 'daily summary fired on the rescheduled (1h) timer, not the stale 2h one');
    });
  });
});
