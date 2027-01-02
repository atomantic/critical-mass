// @ts-check
/**
 * Coverage for the notification config endpoints in settings-routes.js
 * (issue #426): PUT /api/notifications/config must validate the fields that
 * feed notifier.js timer arithmetic (dailySummaryHour, rateLimitMs,
 * quietHours.start/end, the boolean flags), rejecting bad input with 400
 * and leaving the stored config untouched, and must never let a masked
 * bot token round-trip overwrite the real stored token.
 */
const { fetchFixture, parseFixtureJson } = require('./helpers/fetch-fixture');
const { describe, it, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { supportConfigDescriptors } = require('./helpers/config-fs-descriptors');
const path = require('node:path');

const configUtils = require('../src/config/config-utils');
const registerSettingsRoutes = require('../src/routes/settings-routes');
const { createNotifier } = require('../src/gateway/notifier');
const { tradeEvents } = require('../src/trade-events');

/** Let queued microtasks (fetch mock resolution, .json() await, etc) settle. */
const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

const BASE_CONFIG_FILE = path.join(__dirname, '..', 'config.json');
const USER_CONFIG_FILE = path.join(require('../src/config/paths').DATA_DIR, 'config.json');

const SECRET_TOKEN = '123456:SECRET-BOT-TOKEN-abcdef';

const BASE_CONFIG = {
  exchanges: { coinbase: { productId: 'BTC-USDC' } },
  global: {
    notifications: {
      enabled: true,
      telegram: { botToken: SECRET_TOKEN, chatId: '999' },
      rateLimitMs: 5000,
      dailySummaryHour: 20,
      quietHours: { enabled: false, start: 23, end: 7 },
    },
  },
};

const setupFsMocks = (base) => {
  let writtenData = null;
  configUtils._resetConfigCacheForTests();

  mock.method(fs, 'existsSync', (filePath) => {
    if (filePath === BASE_CONFIG_FILE) return base !== null;
    if (filePath === USER_CONFIG_FILE) return writtenData !== null;
    return false;
  });
  mock.method(fs, 'readFileSync', (filePath) => {
    if (filePath === USER_CONFIG_FILE && writtenData !== null) return JSON.stringify(writtenData);
    if (filePath === BASE_CONFIG_FILE && base !== null) return JSON.stringify(base);
    throw new Error(`ENOENT: ${filePath}`);
  });
  let mtime = 0;
  mock.method(fs, 'statSync', (filePath) => {
    if (filePath === USER_CONFIG_FILE && writtenData !== null) return { mtimeMs: ++mtime };
    if (filePath === BASE_CONFIG_FILE && base !== null) return { mtimeMs: ++mtime };
    throw Object.assign(new Error(`ENOENT: ${filePath}`), { code: 'ENOENT' });
  });
  mock.method(fs, 'writeFileSync', (filePath, data) => {
    if (filePath === USER_CONFIG_FILE || String(filePath).startsWith(USER_CONFIG_FILE + '.')) {
      writtenData = JSON.parse(data);
      configUtils._resetConfigCacheForTests();
    }
  });
  mock.method(fs, 'renameSync', () => {});
  mock.method(fs, 'mkdirSync', () => {});
  mock.method(fs, 'rmdirSync', () => {}); // paired with the synthetic lock-directory creation

  supportConfigDescriptors(USER_CONFIG_FILE);

  return { written: () => writtenData };
};

const { createRes, invoke, createFakeApp } = require('./helpers/route-harness');

describe('PUT /api/notifications/config', () => {
  afterEach(() => {
    mock.restoreAll();
    configUtils._resetConfigCacheForTests();
  });

  /** @param {object} [base] */
  const setup = (base = BASE_CONFIG) => {
    const fsMocks = setupFsMocks(base);
    let updateConfigCalls = 0;
    const app = createFakeApp();
    registerSettingsRoutes(app, {
      runBackup: () => assert.fail('unexpected backup'),
      notifier: {
        updateConfig: () => { updateConfigCalls++; },
        sendTest: async () => ({ success: true }),
        getStats: () => ({}),
      },
      exchangeIPCMap: {},
      rescheduleBackupTimer: () => {},
    });
    return { app, fsMocks, getUpdateConfigCalls: () => updateConfigCalls };
  };

  it('GET returns a masked bot token, never the raw one', async () => {
    const { app } = setup();
    const res = await invoke(app, 'GET /api/notifications/config');
    assert.equal(res.body.telegram.botToken, '123456...cdef');
    assert.ok(!JSON.stringify(res.body).includes(SECRET_TOKEN));
  });

  it('reports server timezone without persisting client timezone metadata', async () => {
    const { app, fsMocks } = setup();
    const response = await invoke(app, 'GET /api/notifications/config');
    assert.equal(response.body.timezone, Intl.DateTimeFormat().resolvedOptions().timeZone);
    const result = await invoke(app, 'PUT /api/notifications/config', {
      body: { ...response.body, timezone: 'Pacific/Honolulu', dailySummaryHour: 9 },
    });
    assert.equal(result.statusCode, 200);
    assert.equal(configUtils.getNotificationConfig().dailySummaryHour, 9);
    assert.equal(Object.hasOwn(fsMocks.written().global.notifications, 'timezone'), false);
    assert.equal((await invoke(app, 'GET /api/notifications/config')).body.timezone, response.body.timezone);
  });

  it('GET remains available when an existing config has a non-string bot token', async () => {
    const { app } = setup({
      ...BASE_CONFIG,
      global: { notifications: { ...BASE_CONFIG.global.notifications, telegram: { botToken: 12345, chatId: '999' } } },
    });
    const res = await invoke(app, 'GET /api/notifications/config');
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.telegram.botToken, '');
  });

  it('echoing the masked token back leaves the stored token unchanged', async () => {
    const { app } = setup();
    const res = await invoke(app, 'PUT /api/notifications/config', {
      body: { telegram: { botToken: '123456...cdef', chatId: '1234' } },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(configUtils.getNotificationConfig().telegram.botToken, SECRET_TOKEN);
    assert.equal(configUtils.getNotificationConfig().telegram.chatId, '1234');
  });

  it('an empty token erases the stored token and keeps the other fields', async () => {
    const { app, fsMocks } = setup();
    const res = await invoke(app, 'PUT /api/notifications/config', {
      body: { telegram: { botToken: '' } },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.config.telegram.botToken, '');
    assert.deepStrictEqual(fsMocks.written().global.notifications.telegram, { botToken: '', chatId: '999' });
    assert.ok(!JSON.stringify(fsMocks.written()).includes(SECRET_TOKEN));
    assert.equal((await invoke(app, 'GET /api/notifications/config')).body.telegram.botToken, '');
  });

  it('a real new token is stored', async () => {
    const { app } = setup();
    const newToken = '654321:NEW-REAL-TOKEN-xyz';
    const res = await invoke(app, 'PUT /api/notifications/config', {
      body: { telegram: { botToken: newToken, chatId: '999' } },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(configUtils.getNotificationConfig().telegram.botToken, newToken);
  });

  /** @type {Array<{label: string, body: object, field?: string}>} */
  const invalidCases = [
    { label: 'dailySummaryHour: non-numeric string', body: { dailySummaryHour: 'abc' } },
    { label: 'dailySummaryHour: above range', body: { dailySummaryHour: 24 } },
    { label: 'dailySummaryHour: below range', body: { dailySummaryHour: -1 } },
    { label: 'dailySummaryHour: non-integer', body: { dailySummaryHour: 12.5 } },
    { label: 'rateLimitMs: below floor', body: { rateLimitMs: 0 } },
    { label: 'rateLimitMs: above ceiling', body: { rateLimitMs: 2_147_483_648 } },
    { label: 'rateLimitMs: non-numeric', body: { rateLimitMs: 'fast' } },
    { label: 'quietHours.start: out of range', body: { quietHours: { start: 24 } } },
    { label: 'quietHours.end: out of range', body: { quietHours: { end: -1 } } },
    { label: 'quietHours.enabled: non-boolean', body: { quietHours: { enabled: 'yes' } } },
    { label: 'quietHours: not an object', body: { quietHours: 'always' } },
    { label: 'enabled: non-boolean', body: { enabled: 'true' } },
    ...[12345, {}, []].map((botToken) => ({ label: `telegram.botToken: ${Array.isArray(botToken) ? 'array' : typeof botToken}`, body: { telegram: { botToken } } })),
    { label: 'telegram: non-object', body: { telegram: 'abc' } },
    { label: 'telegram.botToken: too long', body: { telegram: { botToken: 'x'.repeat(201) } } },
    { label: 'telegram.chatId: non-string', body: { telegram: { chatId: 999 } } },
    { label: 'events: non-object', body: { events: [] } },
    { label: 'events: unknown key', body: { events: { unexpected: true } } },
    { label: 'events: non-boolean value', body: { events: { buy_filled: 'yes' } } },
    { label: 'events: non-boolean sentinel filter', body: { events: { sentinel_critical: 'yes' } } },
    { label: 'unknown top-level key', body: { dailySummaryHour: 9, unexpected: true }, field: 'unexpected' },
    { label: 'quietHours: unknown key', body: { quietHours: { typo: 9 } }, field: 'quietHours.typo' },
  ];

  for (const { label, body, field } of invalidCases) {
    it(`rejects ${label} with 400 and leaves stored config unchanged`, async () => {
      const { app, getUpdateConfigCalls } = setup();
      const before = configUtils.getNotificationConfig();
      const res = await invoke(app, 'PUT /api/notifications/config', { body });
      assert.equal(res.statusCode, 400, JSON.stringify(res.body));
      assert.equal(res.body.success, false);
      assert.ok(res.body.errors.length > 0);
      if (field) assert.deepEqual(res.body.errors, [`${field}: unknown field`]);
      assert.deepStrictEqual(configUtils.getNotificationConfig(), before);
      assert.equal(getUpdateConfigCalls(), 0);
    });
  }

  it('accepts valid values, persists them, and calls notifier.updateConfig once', async () => {
    const { app, getUpdateConfigCalls } = setup();
    const res = await invoke(app, 'PUT /api/notifications/config', {
      body: {
        enabled: true,
        telegram: { botToken: '654321:NEW-REAL-TOKEN-xyz', chatId: '999' },
        events: { buy_filled: false, error: true },
        dailySummaryHour: 9,
        rateLimitMs: 15000,
        quietHours: { enabled: true, start: 22, end: 6 },
      },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    const stored = configUtils.getNotificationConfig();
    assert.equal(stored.dailySummaryHour, 9);
    assert.equal(stored.telegram.botToken, '654321:NEW-REAL-TOKEN-xyz');
    assert.equal(stored.events.buy_filled, false);
    assert.equal(stored.rateLimitMs, 15000);
    assert.deepStrictEqual(stored.quietHours, { enabled: true, start: 22, end: 6 });
    assert.equal(getUpdateConfigCalls(), 1);
  });

  it('PUT returns the saved config, deep-equal to the following GET with the token masked', async () => {
    const { app } = setup();
    const res = await invoke(app, 'PUT /api/notifications/config', {
      body: { dailySummaryHour: 6, telegram: { chatId: '42' }, events: { tp_placed: true } },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.config.dailySummaryHour, 6);
    assert.equal(res.body.config.telegram.chatId, '42');
    assert.equal(res.body.config.telegram.botToken, '123456...cdef');
    assert.ok(!JSON.stringify(res.body).includes(SECRET_TOKEN));
    const read = await invoke(app, 'GET /api/notifications/config');
    assert.deepStrictEqual(res.body.config, read.body);
  });

  it('reads a hand-edited out-of-range value as its default and logs the field, not the token', async (t) => {
    const lines = [];
    for (const channel of /** @type {const} */ (['log', 'warn', 'error'])) {
      t.mock.method(console, channel, (...args) => { lines.push(args.map(String).join(' ')); });
    }
    const badToken = `${SECRET_TOKEN}${'x'.repeat(200)}`;
    const { app } = setup({
      ...BASE_CONFIG,
      global: { notifications: { ...BASE_CONFIG.global.notifications, rateLimitMs: 10, telegram: { botToken: badToken, chatId: '999' } } },
    });
    const res = await invoke(app, 'GET /api/notifications/config');
    assert.equal(res.body.rateLimitMs, 5000);
    assert.equal(res.body.telegram.botToken, '');
    const logged = lines.join('\n');
    assert.match(logged, /notifications\.rateLimitMs/);
    assert.match(logged, /notifications\.telegram\.botToken/);
    assert.ok(!logged.includes(SECRET_TOKEN), 'the stored token must never be logged');
  });

  // Issue #2493 — sentinel_critical/sentinel_warning (and the fatal_error
  // split) are event filters since the News Sentinel toggles shipped. They
  // must be accepted (previously the schema rejected them as unknown fields,
  // which made the filter unusable).
  it('accepts sentinel filter updates and persists them', async () => {
    const { app } = setup();
    const res = await invoke(app, 'PUT /api/notifications/config', {
      body: { events: { sentinel_warning: false, sentinel_critical: true, fatal_error: true } },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    const stored = configUtils.getNotificationConfig();
    assert.equal(stored.events.sentinel_warning, false);
    assert.equal(stored.events.sentinel_critical, true);
    assert.equal(stored.events.fatal_error, true);
  });

  // Issue #2493 acceptance: after the PUT, the next sentinel_warning event is
  // not sent while sentinel_critical still is. The notifier reads the stored
  // config from config-utils, so this exercises the whole persistence path.
  it('a following sentinel_warning event is not sent while sentinel_critical still is', async (t) => {
    // Keep the five-second event flush away from the 20:00 local daily summary.
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date(2026, 0, 15, 12).getTime() });
    const { app } = setup();
    const put = await invoke(app, 'PUT /api/notifications/config', {
      body: { events: { sentinel_warning: false } },
    });
    assert.equal(put.statusCode, 200);

    const calls = [];
    const originalFetch = global.fetch;
    global.fetch = fetchFixture(async (url, options) => {
      calls.push({ url, body: parseFixtureJson(options.body) });
      return { ok: true, status: 200, statusText: 'OK', json: async () => ({}) };
    });
    t.after(() => { global.fetch = originalFetch; });

    const notifier = createNotifier();
    notifier.start();
    t.after(() => notifier.stop());

    const emit = (type, message) => tradeEvents.emit('trade', { type, exchange: 'sentinel', message, data: {}, timestamp: new Date().toISOString() });
    emit('sentinel_warning', 'News Warning\nW-MARK');
    emit('sentinel_critical', 'NEWS ALERT\nC-MARK');
    t.mock.timers.tick(5000);
    await flushMicrotasks();

    assert.equal(calls.length, 1);
    assert.ok(!calls[0].body.text.includes('W-MARK'), 'suppressed sentinel_warning must not be sent');
    assert.ok(calls[0].body.text.includes('NEWS ALERT'));
    assert.ok(calls[0].body.text.includes('C-MARK'));
  });

  it('saves Buy Filled changes with an existing legacy Entry Filled setting', async () => {
    const { app } = setup({
      ...BASE_CONFIG,
      global: { notifications: { ...BASE_CONFIG.global.notifications, events: { buy_filled: true, entry_filled: false } } },
    });
    const res = await invoke(app, 'PUT /api/notifications/config', {
      body: { events: { buy_filled: false } },
    });
    assert.equal(res.statusCode, 200);
    const saved = configUtils.getNotificationConfig();
    assert.equal(saved.events.buy_filled, false);
    assert.equal(saved.events.entry_filled, false);
  });

  it('boundary hours 0 and 23 are accepted for dailySummaryHour and quietHours', async () => {
    const { app } = setup();
    for (const hour of [0, 23]) {
      const res = await invoke(app, 'PUT /api/notifications/config', {
        body: { dailySummaryHour: hour, quietHours: { start: hour, end: hour } },
      });
      assert.equal(res.statusCode, 200, `hour ${hour}`);
    }
  });
});
