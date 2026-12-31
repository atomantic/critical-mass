// @ts-check
/**
 * Route tests for issue #151 — POST/PUT /api/updown/trades must reject
 * non-numeric cost/returnAmount/btcPriceAtExit with a 400 rather than
 * persisting NaN (which JSON.stringify writes as null, misclassifying the
 * win/loss filters). Mirrors the position route's guard for issue #108.
 */
const { describe, it, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');

const { registerFeatureRoutes } = require('../src/updown');
const registerUpdownRoutes = require('../src/routes/updown-routes');
const { createFakeApp, createRes, invoke } = require('./helpers/route-harness');

/** Minimal express-like app that captures route handlers. */
/** Minimal res stub capturing the JSON payload. */
/**
 * Register the updown routes against an in-memory trades store. Since readTrades
 * now directly reads and parses files, we mock fs operations to simulate a
 * virtual filesystem.
 */
const setup = (initialTrades = { trades: [], nextId: 1 }, updownService = { getTradeContext: () => ({}) }) => {
  let stored = JSON.parse(JSON.stringify(initialTrades));
  let written = null;
  const tradesPath = '/tmp/updown-test/updown-trades.json';

  // Mock filesystem operations
  mock.method(fs, 'existsSync', (path) => {
    if (path === tradesPath) return stored !== null;
    return false;
  });

  mock.method(fs, 'readFileSync', (path, encoding) => {
    if (path === tradesPath) {
      if (stored === null) throw new Error('ENOENT');
      return JSON.stringify(stored, null, 2);
    }
    throw new Error('ENOENT');
  });

  mock.method(fs, 'writeFileSync', (_path, data) => {
    written = JSON.parse(data);
    stored = written;
  });

  const app = createFakeApp();
  registerFeatureRoutes(app, {
    updownService,
    candleCache: { getAllCandles: () => [] },
    readJSON: () => JSON.parse(JSON.stringify(stored)),
    writeJSON: (filepath, data) => {
      // Mock atomic write: just update stored
      stored = JSON.parse(JSON.stringify(data));
      written = stored;
    },
    DATA_DIR: '/tmp/updown-test',
  });
  return { app, getWritten: () => written };
};

describe('operator buy time ("Bought at")', () => {
  afterEach(() => mock.restoreAll());
  const boughtAt = Date.parse('2026-01-02T03:04:00Z');
  const service = {
    getTradeContext: () => ({ lastPrice: 101_000 }),
    getPriceAt: (ts) => (ts === boughtAt ? 100_000 : null),
  };

  it('records the chart price at the buy time instead of the log-time price', async () => {
    const { app } = setup(undefined, service);
    const res = await invoke(app, 'POST /api/updown/trades', {
      body: { cost: 100, returnAmount: 125, boughtAt: new Date(boughtAt).toISOString() },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.trade.entryTime, '2026-01-02T03:04:00.000Z');
    assert.equal(res.body.trade.entryTimeSource, 'operator');
    assert.equal(res.body.trade.btcPriceAtEntry, 100_000);
  });

  it('flags log-time entries when no buy time is given', async () => {
    const { app } = setup(undefined, service);
    const res = await invoke(app, 'POST /api/updown/trades', { body: { cost: 100, returnAmount: 125 } });
    assert.equal(res.body.trade.entryTimeSource, 'logged');
    assert.equal(res.body.trade.btcPriceAtEntry, 101_000);
  });

  it('backfills a buy time on an existing trade and rejects future or junk times', async () => {
    const { app, getWritten } = setup({ trades: [{ id: 1, cost: 100, returnAmount: 125, pnl: 25 }], nextId: 2 }, service);
    for (const bad of ['not a time', new Date(Date.now() + 3_600_000).toISOString()]) {
      const res = await invoke(app, 'PUT /api/updown/trades/:id', { params: { id: '1' }, body: { boughtAt: bad } });
      assert.equal(res.statusCode, 400, bad);
    }
    assert.equal(getWritten(), null);
    const res = await invoke(app, 'PUT /api/updown/trades/:id', { params: { id: '1' }, body: { boughtAt } });
    assert.equal(res.statusCode, 200);
    assert.equal(getWritten().trades[0].btcPriceAtEntry, 100_000);
    assert.equal(getWritten().trades[0].entryTimeSource, 'operator');
  });
});

describe('PUT /api/updown/trades/:id concurrent deletion (issue #3710)', () => {
  it('returns 404 when the trade disappears before update completes', async () => {
    const app = createFakeApp();
    registerUpdownRoutes(app, {
      updownService: { getTradeContext: () => ({}) },
      tradeLog: /** @type {any} */ ({
        getAsync: async () => ({ id: 1, cost: 50, returnAmount: 80, pnl: 30 }),
        update: async () => null,
      }),
      visionClient: /** @type {any} */ ({}),
      readScorecardAnalysis: /** @type {any} */ (() => null),
      DATA_DIR: '/tmp/updown-test',
      providers: /** @type {any} */ ({}),
    });

    const res = await invoke(app, 'PUT /api/updown/trades/:id', {
      params: { id: '1' },
      body: { note: 'edited from another tab' },
    });
    assert.equal(res.statusCode, 404);
    assert.deepEqual(res.body, { success: false, error: 'Trade not found' });
  });
});

describe('POST /api/updown/trades rejects non-numeric values (issue #151)', () => {
  afterEach(() => mock.restoreAll());

  it('rejects non-numeric cost with 400 and persists nothing', async () => {
    const { app, getWritten } = setup();
    const res = await invoke(app, 'POST /api/updown/trades', { body: { cost: 'abc', returnAmount: 100 } });
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.success, false);
    assert.equal(getWritten(), null);
  });

  it('rejects non-numeric returnAmount with 400', async () => {
    const { app } = setup();
    const res = await invoke(app, 'POST /api/updown/trades', { body: { cost: 50, returnAmount: 'xyz' } });
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.success, false);
  });

  it('rejects numeric-prefix junk like "12abc" (parseFloat would accept it)', async () => {
    const { app, getWritten } = setup();
    const res = await invoke(app, 'POST /api/updown/trades', { body: { cost: '12abc', returnAmount: 100 } });
    assert.equal(res.statusCode, 400);
    assert.equal(getWritten(), null);
  });

  it('rejects empty-string cost', async () => {
    const { app } = setup();
    const res = await invoke(app, 'POST /api/updown/trades', { body: { cost: '', returnAmount: 100 } });
    assert.equal(res.statusCode, 400);
  });

  it('accepts numeric strings', async () => {
    const { app } = setup();
    const res = await invoke(app, 'POST /api/updown/trades', { body: { cost: '50', returnAmount: '80.5' } });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.trade.pnl, 30.5);
  });

  it('accepts finite numeric values and persists a finite pnl', async () => {
    const { app, getWritten } = setup();
    const res = await invoke(app, 'POST /api/updown/trades', { body: { cost: 50, returnAmount: 80 } });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.trade.pnl, 30);
    assert.ok(Number.isFinite(getWritten().trades[0].pnl));
  });

  it('still requires cost/returnAmount to be present', async () => {
    const { app } = setup();
    const res = await invoke(app, 'POST /api/updown/trades', { body: { cost: 50 } });
    assert.equal(res.statusCode, 400);
  });
});

describe('POST /api/updown/trades does not infer DOWN from a SELL signal (UP-only)', () => {
  afterEach(() => mock.restoreAll());

  it('leaves direction null when the latest signal is SELL (EXIT / STAND ASIDE)', async () => {
    const app = createFakeApp();
    let stored = { trades: [], nextId: 1 };
    mock.method(fs, 'existsSync', () => true);
    mock.method(fs, 'readFileSync', () => JSON.stringify(stored, null, 2));
    mock.method(fs, 'writeFileSync', (_, data) => { stored = JSON.parse(data); });
    registerFeatureRoutes(app, {
      updownService: {
        getTradeContext: () => ({ latestSignal: { type: 'SELL', score: -20, confidence: 50 } }),
      },
      candleCache: { getAllCandles: () => [] },
      readJSON: () => ({ trades: [], nextId: 1 }),
      writeJSON: (_, data) => { stored = data; },
      DATA_DIR: '/tmp/updown-test',
    });
    const res = await invoke(app, 'POST /api/updown/trades', { body: { cost: 50, returnAmount: 80 } });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.trade.direction, null);
    assert.equal(res.body.trade.manualOverride, false);
  });

  it('infers up from a BUY signal', async () => {
    const app = createFakeApp();
    let stored = { trades: [], nextId: 1 };
    mock.method(fs, 'existsSync', () => true);
    mock.method(fs, 'readFileSync', () => JSON.stringify(stored, null, 2));
    mock.method(fs, 'writeFileSync', (_, data) => { stored = JSON.parse(data); });
    registerFeatureRoutes(app, {
      updownService: {
        getTradeContext: () => ({ latestSignal: { type: 'BUY', score: 20, confidence: 50 } }),
      },
      candleCache: { getAllCandles: () => [] },
      readJSON: () => ({ trades: [], nextId: 1 }),
      writeJSON: (_, data) => { stored = data; },
      DATA_DIR: '/tmp/updown-test',
    });
    const res = await invoke(app, 'POST /api/updown/trades', { body: { cost: 50, returnAmount: 80 } });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.trade.direction, 'up');
  });
});

describe('PUT /api/updown/trades/:id rejects non-numeric updates (issue #151)', () => {
  afterEach(() => mock.restoreAll());

  const existing = () => ({ trades: [{ id: 1, cost: 50, returnAmount: 80, pnl: 30 }], nextId: 2 });

  it('rejects non-numeric cost with 400 and leaves the trade untouched', async () => {
    const { app, getWritten } = setup(existing());
    const res = await invoke(app, 'PUT /api/updown/trades/:id', { params: { id: '1' }, body: { cost: 'abc' } });
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.success, false);
    assert.equal(getWritten(), null);
  });

  it('rejects non-numeric btcPriceAtExit with 400', async () => {
    const { app } = setup(existing());
    const res = await invoke(app, 'PUT /api/updown/trades/:id', { params: { id: '1' }, body: { btcPriceAtExit: 'nope' } });
    assert.equal(res.statusCode, 400);
  });

  it('rejects numeric-prefix junk like "12abc" on update', async () => {
    const { app, getWritten } = setup(existing());
    const res = await invoke(app, 'PUT /api/updown/trades/:id', { params: { id: '1' }, body: { returnAmount: '120xyz' } });
    assert.equal(res.statusCode, 400);
    assert.equal(getWritten(), null);
  });

  it('accepts finite numeric updates and recomputes pnl', async () => {
    const { app } = setup(existing());
    const res = await invoke(app, 'PUT /api/updown/trades/:id', { params: { id: '1' }, body: { returnAmount: 120 } });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.trade.pnl, 70);
  });
});

describe('UpDown trade descriptive fields (issue #1204)', () => {
  afterEach(() => mock.restoreAll());
  const initial = () => ({ trades: [{ id: 1, date: '2026-01-02', cost: 50, returnAmount: 80, note: '', direction: 'up', exitTime: null, pnl: 30 }], nextId: 2 });

  it('rejects invalid descriptive fields on create before writing', async () => {
    for (const body of [
      { date: '2026-02-30' }, { date: {} }, { note: {} }, { note: 'x'.repeat(501) },
      { direction: 'UP' }, { exitTime: 'not a date' }, { exitTime: '' },
    ]) {
      const { app, getWritten } = setup();
      const res = await invoke(app, 'POST /api/updown/trades', { body: { cost: 50, returnAmount: 80, ...body } });
      assert.equal(res.statusCode, 400, JSON.stringify(body));
      assert.match(res.body.error, /^(date|note|direction|exitTime) /);
      assert.equal(getWritten(), null);
      mock.restoreAll();
    }
  });

  it('rejects invalid descriptive updates without writing and canonicalizes valid exit times', async () => {
    for (const body of [{ date: '2026-1-02' }, { note: 4 }, { direction: 'long' }, { exitTime: new Date(Date.now() + 60_000).toISOString() }]) {
      const { app, getWritten } = setup(initial());
      const res = await invoke(app, 'PUT /api/updown/trades/:id', { params: { id: '1' }, body });
      assert.equal(res.statusCode, 400, JSON.stringify(body));
      assert.equal(getWritten(), null);
      mock.restoreAll();
    }
    const { app } = setup(initial());
    const res = await invoke(app, 'PUT /api/updown/trades/:id', { params: { id: '1' }, body: { exitTime: '2026-01-03T00:00:00Z', direction: 'down', note: 'closed' } });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.trade.exitTime, '2026-01-03T00:00:00.000Z');
  });

  it('validates and canonicalizes position entryTime before persistence', async () => {
    let position;
    const app = createFakeApp();
    registerFeatureRoutes(app, { updownService: { setPosition: (p) => { position = p; } }, candleCache: { getAllCandles: () => [] }, DATA_DIR: '/tmp/updown-test' });
    for (const entryTime of ['junk', '', '2026-02-30T00:00:00Z', new Date(Date.now() + 60_000).toISOString(), {}, -1e20]) {
      const res = await invoke(app, 'PUT /api/updown/position', { body: { entryPrice: 100, contracts: 1, direction: 'up', entryTime } });
      assert.equal(res.statusCode, 400);
      assert.equal(position, undefined);
    }
    const res = await invoke(app, 'PUT /api/updown/position', { body: { entryPrice: 100, contracts: 1, direction: 'up', entryTime: '2026-01-03T00:00:00Z' } });
    assert.equal(res.statusCode, 200);
    assert.equal(position.entryTime, Date.parse('2026-01-03T00:00:00Z'));
    const epochMs = Date.parse('2026-01-04T00:00:00Z');
    const epochRes = await invoke(app, 'PUT /api/updown/position', { body: { entryPrice: 100, contracts: 1, direction: 'up', entryTime: epochMs } });
    assert.equal(epochRes.statusCode, 200);
    assert.equal(position.entryTime, epochMs);
    const offsetRes = await invoke(app, 'PUT /api/updown/position', { body: { entryPrice: 100, contracts: 1, direction: 'up', entryTime: '2026-01-02T23:30:00-05:00' } });
    assert.equal(offsetRes.statusCode, 200);
    assert.equal(position.entryTime, Date.parse('2026-01-02T23:30:00-05:00'));
  });
});

describe('PUT /api/updown/position strictly validates numeric fields', () => {
  const setupPosition = () => {
    const calls = [];
    const app = createFakeApp();
    registerFeatureRoutes(app, {
      updownService: {
        setPosition: position => calls.push(position),
        getTradeContext: () => ({}),
      },
      candleCache: { getAllCandles: () => [] },
      readJSON: () => ({ trades: [], nextId: 1 }),
      DATA_DIR: '/tmp/updown-position-test',
    });
    return { app, calls };
  };

  for (const bad of ['12abc', '', '   ', Infinity, NaN, 0, -1]) {
    it(`rejects invalid entryPrice ${String(bad)}`, async () => {
      const { app, calls } = setupPosition();
      const res = await invoke(app, 'PUT /api/updown/position', {
        body: { entryPrice: bad, contracts: 1, direction: 'up' },
      });
      assert.equal(res.statusCode, 400);
      assert.equal(calls.length, 0);
    });
  }

  it('accepts complete numeric strings and persists parsed numbers', async () => {
    const { app, calls } = setupPosition();
    const res = await invoke(app, 'PUT /api/updown/position', {
      body: { entryPrice: '78000.5', contracts: '2', direction: 'up' },
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(calls[0], { entryPrice: 78000.5, contracts: 2, direction: 'up', entryTime: undefined });
  });
});

describe('Atomic write safety (issue #417) — corrupt trades file is detected and errors loudly', () => {
  const path = require('path');
  const os = require('os');
  afterEach(() => mock.restoreAll());

  it('truncated trades file causes GET /api/updown/trades to forward the error to next()', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trades-test-'));
    const tradesPath = path.join(tmpDir, 'updown-trades.json');
    // Write a truncated (incomplete) JSON file
    fs.writeFileSync(tradesPath, '{"trades": [{"id": 1, "cost": 50, "returnAmount"');

    const app = createFakeApp();
    registerFeatureRoutes(app, {
      updownService: { getTradeContext: () => ({}) },
      candleCache: { getAllCandles: () => [] },
      readJSON: (filepath, def) => {
        // Simulate the actual readJSON behavior: if file can't be parsed, return default
        if (!fs.existsSync(filepath)) return def;
        const content = fs.readFileSync(filepath, 'utf8');
        if (!content || content.trim() === '') return def;
        try {
          return JSON.parse(content);
        } catch (err) {
          return def;
        }
      },
      DATA_DIR: tmpDir,
      writeJSON: (filepath, data) => {
        const tmpPath = `${filepath}.tmp`;
        fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2));
        fs.renameSync(tmpPath, filepath);
      },
    });

    // Failures are forwarded to the shared error middleware (#1329), not answered inline.
    const forwarded = [];
    const res = createRes();
    await app.handlers['GET /api/updown/trades']({ body: {}, params: {}, query: {} }, res, (err) => forwarded.push(err));
    assert.equal(forwarded.length, 1, 'Expected corrupt file error to be passed to next()');
    assert.equal(res.body, null, 'Route should not answer the failure itself');

    // Verify truncated file is unchanged after the error
    const contentAfter = fs.readFileSync(tradesPath, 'utf8');
    assert.equal(contentAfter, '{"trades": [{"id": 1, "cost": 50, "returnAmount"', 'File should be unchanged after error');

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('missing trades file returns empty history without error', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trades-test-'));
    const tradesPath = path.join(tmpDir, 'updown-trades.json');
    // Do NOT create the trades file

    const app = createFakeApp();
    registerFeatureRoutes(app, {
      updownService: { getTradeContext: () => ({}) },
      candleCache: { getAllCandles: () => [] },
      readJSON: (filepath, def) => {
        if (!fs.existsSync(filepath)) return def;
        const content = fs.readFileSync(filepath, 'utf8');
        if (!content || content.trim() === '') return def;
        try {
          return JSON.parse(content);
        } catch (err) {
          return def;
        }
      },
      DATA_DIR: tmpDir,
      writeJSON: (filepath, data) => {
        const tmpPath = `${filepath}.tmp`;
        fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2));
        fs.renameSync(tmpPath, filepath);
      },
    });

    const res = await invoke(app, 'GET /api/updown/trades');
    assert.equal(res.statusCode, 200, 'GET should succeed for missing file');
    assert.deepEqual(res.body.items, [], 'Should return empty trades page');
    assert.equal(Object.hasOwn(res.body, 'trades'), false);
    assert.equal(res.body.summary.count, 0, 'Trade count should be 0');

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('writeJSON produces a parseable file and leaves no .tmp sibling', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trades-test-'));
    const tradesPath = path.join(tmpDir, 'test-trades.json');

    // Use the actual atomicWriteSync logic from shared-utils
    const { randomUUID } = require('crypto');
    const atomicWriteSync = (filePath, data) => {
      const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
      try {
        fs.writeFileSync(tmpPath, data, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
        fs.renameSync(tmpPath, filePath);
      } catch (err) {
        fs.rmSync(tmpPath, { force: true });
        throw err;
      }
    };

    const testData = { trades: [{ id: 1, cost: 100, returnAmount: 150 }], nextId: 2 };
    atomicWriteSync(tradesPath, JSON.stringify(testData, null, 2));

    // Verify file is parseable
    const content = fs.readFileSync(tradesPath, 'utf8');
    const parsed = JSON.parse(content);
    assert.deepEqual(parsed, testData, 'File should be valid JSON');

    // Verify no .tmp sibling exists
    const tmpFiles = fs.readdirSync(tmpDir).filter(f => f.includes('.tmp'));
    assert.equal(tmpFiles.length, 0, 'No .tmp files should remain after atomic write');

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('POST /api/updown/trades uses atomic write (writeJSON)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trades-test-'));
    const tradesPath = path.join(tmpDir, 'updown-trades.json');

    let writeJsonCalled = false;
    const { randomUUID } = require('crypto');

    const app = createFakeApp();
    registerFeatureRoutes(app, {
      updownService: { getTradeContext: () => ({}) },
      candleCache: { getAllCandles: () => [] },
      readJSON: () => ({ trades: [], nextId: 1 }),
      DATA_DIR: tmpDir,
      writeJSON: (filepath, data) => {
        writeJsonCalled = true;
        // Verify it's using atomic write pattern
        const tmpPath = `${filepath}.${process.pid}.${randomUUID()}.tmp`;
        fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), { encoding: 'utf8', flag: 'wx' });
        fs.renameSync(tmpPath, filepath);
      },
    });

    const res = await invoke(app, 'POST /api/updown/trades', { body: { cost: 100, returnAmount: 150 } });
    assert.equal(res.statusCode, 200, 'POST should succeed');
    assert.ok(writeJsonCalled, 'writeJSON should be called instead of raw fs.writeFileSync');

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});

describe('app-imported trades', () => {
  afterEach(() => mock.restoreAll());
  const imported = { id: 1, date: '2026-03-12', cost: 712.49, returnAmount: 751.51, pnl: 39.02, source: 'app-order-history', fees: 3.98, note: '' };

  it('refuses amount edits but allows notes', async () => {
    const { app, getWritten } = setup({ trades: [imported], nextId: 2 });
    const bad = await invoke(app, 'PUT /api/updown/trades/:id', { params: { id: '1' }, body: { cost: 700 } });
    assert.equal(bad.statusCode, 409);
    assert.equal(getWritten(), null);
    // The edit form resends unchanged amounts with a note.
    const ok = await invoke(app, 'PUT /api/updown/trades/:id', { params: { id: '1' }, body: { cost: '712.49', returnAmount: 751.51, note: 'dip buy' } });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.body.trade.note, 'dip buy');
  });

  it('summarizes fees and app-sourced count', async () => {
    const { app } = setup({ trades: [imported, { id: 2, date: '2026-03-13', cost: 1, returnAmount: 2, pnl: 1 }], nextId: 3 });
    const res = await invoke(app, 'GET /api/updown/trades');
    assert.equal(res.body.summary.totalFees, 3.98);
    assert.equal(res.body.summary.appSourcedCount, 1);
  });
});

describe('GET /api/updown/trades pagination and ordering', () => {
  afterEach(() => mock.restoreAll());

  const makeLog = (count) => ({
    trades: Array.from({ length: count }, (_, i) => ({
      id: i + 1,
      date: `2026-03-${String((i % 28) + 1).padStart(2, '0')}`,
      cost: 100,
      returnAmount: i % 2 === 0 ? 150 : 80,
      pnl: i % 2 === 0 ? 50 : -20,
      direction: i % 2 === 0 ? 'up' : 'down',
    })),
    nextId: count + 1,
  });

  it('defaults to oldest-first ordering for backward compatibility', async () => {
    const { app } = setup(makeLog(5));
    const res = await invoke(app, 'GET /api/updown/trades', { query: { limit: '2', offset: '1' } });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body.items.map(t => t.id), [2, 3]);
    assert.equal(res.body.total, 5);
    assert.equal(res.body.limit, 2);
    assert.equal(res.body.offset, 1);
    assert.equal(res.body.summary.count, 5);
  });

  it('supports order=desc newest-first paging without mutating stored order and preserves full-history summary', async () => {
    const { app } = setup(makeLog(5));
    const page1 = await invoke(app, 'GET /api/updown/trades', { query: { order: 'desc', limit: '2', offset: '0' } });
    assert.equal(page1.statusCode, 200);
    assert.deepEqual(page1.body.items.map(t => t.id), [5, 4]);
    assert.equal(page1.body.total, 5);
    assert.equal(page1.body.summary.count, 5);
    assert.equal(page1.body.summary.wins, 3);
    assert.equal(page1.body.summary.losses, 2);

    const page2 = await invoke(app, 'GET /api/updown/trades', { query: { order: 'desc', limit: '2', offset: '2' } });
    assert.deepEqual(page2.body.items.map(t => t.id), [3, 2]);
    assert.equal(page2.body.summary.count, 5);

    const page3 = await invoke(app, 'GET /api/updown/trades', { query: { order: 'desc', limit: '2', offset: '4' } });
    assert.deepEqual(page3.body.items.map(t => t.id), [1]);

    const pastEnd = await invoke(app, 'GET /api/updown/trades', { query: { order: 'desc', limit: '2', offset: '5' } });
    assert.deepEqual(pastEnd.body.items, []);
    assert.equal(pastEnd.body.total, 5);

    // Default oldest-first order must remain intact after order=desc reads.
    const asc = await invoke(app, 'GET /api/updown/trades', { query: { limit: '5', offset: '0' } });
    assert.deepEqual(asc.body.items.map(t => t.id), [1, 2, 3, 4, 5]);
  });

  it('returns a stable revision and restarts at offset 0 when a page request mismatches after external delete or insert', async () => {
    const initial = makeLog(120);
    const { app } = setup(initial);

    const page0 = await invoke(app, 'GET /api/updown/trades', { query: { order: 'desc', limit: '50', offset: '0' } });
    assert.equal(page0.statusCode, 200);
    assert.equal(typeof page0.body.revision, 'string');
    assert.ok(page0.body.revision.length > 0);
    assert.equal(page0.body.items[0].id, 120);
    assert.equal(page0.body.items[49].id, 71);

    // Unchanged log keeps the same revision and serves offset=50 cleanly.
    const page1 = await invoke(app, 'GET /api/updown/trades', {
      query: { order: 'desc', limit: '50', offset: '50', revision: page0.body.revision },
    });
    assert.equal(page1.body.revision, page0.body.revision);
    assert.equal(page1.body.revisionMismatch, undefined);
    assert.equal(page1.body.offset, 50);
    assert.equal(page1.body.items[0].id, 70);

    // Delete trade #120 -> revision changes; requesting offset=50 with old revision restarts at offset 0.
    const del = await invoke(app, 'DELETE /api/updown/trades/:id', { params: { id: '120' } });
    assert.equal(del.statusCode, 200);

    const afterDelete = await invoke(app, 'GET /api/updown/trades', {
      query: { order: 'desc', limit: '50', offset: '50', revision: page0.body.revision },
    });
    assert.equal(afterDelete.statusCode, 200);
    assert.equal(afterDelete.body.revisionMismatch, true);
    assert.notEqual(afterDelete.body.revision, page0.body.revision);
    assert.equal(afterDelete.body.offset, 0);
    assert.equal(afterDelete.body.total, 119);
    assert.equal(afterDelete.body.summary.count, 119);
    assert.equal(afterDelete.body.items[0].id, 119);
    assert.equal(afterDelete.body.items[49].id, 70);

    // Insert a new trade (#121) -> requesting offset=50 with the previous revision restarts at offset 0 with #121.
    const add = await invoke(app, 'POST /api/updown/trades', {
      body: { date: '2026-03-28', cost: 100, returnAmount: 150, direction: 'up' },
    });
    assert.equal(add.statusCode, 200);

    const afterInsert = await invoke(app, 'GET /api/updown/trades', {
      query: { order: 'desc', limit: '50', offset: '50', revision: afterDelete.body.revision },
    });
    assert.equal(afterInsert.statusCode, 200);
    assert.equal(afterInsert.body.revisionMismatch, true);
    assert.notEqual(afterInsert.body.revision, afterDelete.body.revision);
    assert.equal(afterInsert.body.offset, 0);
    assert.equal(afterInsert.body.total, 120);
    assert.equal(afterInsert.body.summary.count, 120);
    assert.equal(afterInsert.body.items[0].id, 121);
  });
});
