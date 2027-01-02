// @ts-check
const { describe, it, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');

const configUtils = require('../src/config/config-utils');
const { IPC_CHANNELS } = require('../src/ipc/ipc-protocol');
const { parseFillsQuery, createTransactionsReadView } = require('../src/ledger/transactions-regime-query');
const { registerRegimeIpcHandlers } = require('../src/ipc/regime-ipc-handlers');
const {
  EXPORT_PAGE_SIZE,
  CSV_COLUMNS,
  neutralizeCsvFormula,
  escapeCsvField,
  formatFillCsvRow,
  parseExportQuery,
} = require('../src/ledger/transactions-export');
const registerRegimeRoutes = require('../src/routes/regime-routes');
const { supportConfigDescriptors } = require('./helpers/config-fs-descriptors');
const { createFakeApp } = require('./helpers/route-harness');

const BASE_CONFIG_FILE = path.join(__dirname, '..', 'config.json');
const USER_CONFIG_FILE = path.join(require('../src/config/paths').DATA_DIR, 'config.json');

const BASE_CONFIG = {
  exchanges: {
    coinbase: {
      pairs: {
        'BTC-USDC': {
          productId: 'BTC-USDC',
          enabled: true,
          dryRun: false,
          regime: { enabled: true, baseSizeUsdc: 100 },
        },
      },
    },
  },
};

const setupFsMocks = () => {
  configUtils._resetConfigCacheForTests();
  mock.method(fs, 'existsSync', (filePath) => filePath === USER_CONFIG_FILE || filePath === BASE_CONFIG_FILE);
  mock.method(fs, 'readFileSync', (filePath) => {
    if (filePath === USER_CONFIG_FILE || filePath === BASE_CONFIG_FILE) return JSON.stringify(BASE_CONFIG);
    throw new Error(`ENOENT: ${filePath}`);
  });
  let mtime = 0;
  mock.method(fs, 'statSync', (filePath) => {
    if (filePath === USER_CONFIG_FILE || filePath === BASE_CONFIG_FILE) return { mtimeMs: ++mtime };
    throw Object.assign(new Error(`ENOENT: ${filePath}`), { code: 'ENOENT' });
  });
  supportConfigDescriptors(USER_CONFIG_FILE);
};

/**
 * @param {{ writeReturn?: boolean | ((chunk: string, writeIndex: number) => boolean) }} [options]
 */
const createStreamRes = (options = {}) => {
  /** @type {Record<string, string>} */
  const headers = {};
  /** @type {string[]} */
  const chunks = [];
  const writeReturn = options.writeReturn ?? true;
  let writeIndex = 0;
  return Object.assign(new EventEmitter(), {
    statusCode: 200,
    headers,
    headersSent: false,
    destroyed: false,
    writableEnded: false,
    closed: false,
    body: null,
    chunks,
    ended: false,
    status(code) { this.statusCode = code; return this; },
    setHeader(name, value) { headers[name.toLowerCase()] = String(value); },
    json(payload) { this.headersSent = true; this.body = payload; this.ended = true; this.writableEnded = true; return this; },
    write(chunk) {
      this.headersSent = true;
      const text = String(chunk);
      chunks.push(text);
      const idx = writeIndex++;
      return typeof writeReturn === 'function' ? writeReturn(text, idx) : writeReturn;
    },
    end(chunk) {
      this.headersSent = true;
      if (chunk !== undefined) chunks.push(String(chunk));
      this.ended = true;
      this.writableEnded = true;
      return this;
    },
    destroy() { this.destroyed = true; return this; },
    text() { return chunks.join(''); },
  });
};

describe('transactions export formatting and validation', () => {
  it('neutralizes spreadsheet formula prefixes on string IDs while preserving negative numbers', () => {
    assert.equal(neutralizeCsvFormula('=SUM(A1:A2)'), "'=SUM(A1:A2)");
    assert.equal(neutralizeCsvFormula('+cmd|calc'), "'+cmd|calc");
    assert.equal(neutralizeCsvFormula('-1+1'), "'-1+1");
    assert.equal(neutralizeCsvFormula('@malicious'), "'@malicious");
    assert.equal(neutralizeCsvFormula('\t=1'), "'\t=1");
    assert.equal(neutralizeCsvFormula('\r=1'), "'\r=1");
    assert.equal(neutralizeCsvFormula('\n=1'), "'\n=1");
    assert.equal(neutralizeCsvFormula('\nplain'), "'\nplain");
    assert.equal(neutralizeCsvFormula(' =SUM(A1:A2)'), "' =SUM(A1:A2)");
    assert.equal(neutralizeCsvFormula('   +cmd|calc'), "'   +cmd|calc");
    assert.equal(neutralizeCsvFormula('  -1+1'), "'  -1+1");
    assert.equal(neutralizeCsvFormula(' \u00a0@evil'), "' \u00a0@evil");
    assert.equal(neutralizeCsvFormula('ord-94f2-a18c'), 'ord-94f2-a18c');
    assert.equal(neutralizeCsvFormula(' normal text'), ' normal text');

    assert.equal(escapeCsvField('a,b'), '"a,b"');
    assert.equal(escapeCsvField('a"b'), '"a""b"');
    assert.equal(escapeCsvField('a\nb'), '"a\nb"');

    const row = formatFillCsvRow({
      timestamp: Date.UTC(2026, 11, 29, 14, 32, 18),
      orderId: '=HYPERLINK("http://evil")',
      tradeId: '@trd,1',
      cycleId: 'cyc-041',
      side: 'sell',
      size: 0.025,
      price: 93140,
      quoteAmount: 2328.5,
      netFee: -0.5,
      feeAsset: 'USDC',
      holdbackAsset: -0.001,
      holdbackValue: -93.14,
      pnl: -12.34,
    });
    assert.ok(row.endsWith('\r\n'));
    assert.ok(row.includes('"\'=HYPERLINK(""http://evil"")"'));
    assert.ok(row.includes('"\'@trd,1"'));
    // Numeric cells remain unprefixed so spreadsheets parse them as negative numbers.
    assert.ok(row.includes(',-0.5,USDC,-0.001,-93.14,-12.34\r\n'));
  });

  it('handles malformed legacy out-of-range timestamps like 1e20 without throwing mid-export', () => {
    const legacyRow = formatFillCsvRow({
      timestamp: 1e20,
      orderId: 'ord-legacy-1',
      tradeId: 'trd-legacy-1',
      cycleId: 'cyc-001',
      side: 'buy',
      size: 0.01,
      price: 50000,
      quoteAmount: 500,
      netFee: 0.25,
      feeAsset: 'USDC',
      holdbackAsset: null,
      holdbackValue: null,
      pnl: null,
    });
    assert.ok(legacyRow.startsWith('100000000000000000000,ord-legacy-1,'));
    assert.ok(legacyRow.endsWith('\r\n'));

    const negLegacyRow = formatFillCsvRow({
      timestamp: -1e20,
      orderId: 'ord-legacy-2',
      tradeId: 'trd-legacy-2',
      cycleId: 'cyc-001',
      side: 'sell',
      size: 0.01,
      price: 50000,
      quoteAmount: 500,
      netFee: -0.25,
      feeAsset: 'USDC',
      holdbackAsset: 0,
      holdbackValue: 0,
      pnl: -1,
    });
    assert.ok(negLegacyRow.startsWith("'-100000000000000000000,ord-legacy-2,"));
  });

  it('rejects unsupported export formats and invalid filter/date parameters', () => {
    for (const input of [
      { format: 'xml' },
      { format: '' },
      { format: 'csv', from: 'bad-date' },
      { format: 'json', from: '2026-12-10', to: '2026-12-01' },
      { format: 'csv', search: 'x'.repeat(201) },
    ]) {
      const parsed = parseExportQuery(input);
      assert.equal(parsed.success, false, JSON.stringify(input));
      if (parsed.success === false) assert.equal(parsed.statusCode, 400, JSON.stringify(input));
    }
  });
});

describe('GET /api/:exchange/regime/fills/export', () => {
  afterEach(() => {
    mock.restoreAll();
    configUtils._resetConfigCacheForTests();
  });

  const makeFills = (count) => Array.from({ length: count }, (_, i) => ({
    tradeId: `trd-${String(i).padStart(4, '0')}`,
    orderId: i === 0 ? '=EVIL-ORDER' : `ord-94f2-${String(i).padStart(4, '0')}`,
    timestamp: Date.UTC(2026, 11, 1) + i * 60_000,
    cycleId: `cyc-${i % 3}`,
    side: i % 2 === 0 ? 'buy' : 'sell',
    size: 0.01,
    price: 90000 + i,
    quoteAmount: 900 + i / 100,
    fee: 0.5,
    netFee: 0.5,
    feeAsset: 'USDC',
  }));

  it('streams all 2,500 filtered rows across bounded 1,000-row IPC pages in CSV and JSON', async () => {
    setupFsMocks();
    const view = createTransactionsReadView(() => makeFills(2500), () => 'rev-1', 'BTC');
    /** @type {Array<Record<string, unknown>>} */
    const ipcCalls = [];
    let chunksBeforePage1 = 0;
    let activeRes = null;
    const app = createFakeApp();
    registerRegimeRoutes(app, {
      exchangeIPCMap: {
        coinbase: {
          request: async (channel, payload) => {
            assert.equal(channel, IPC_CHANNELS.REGIME_FILLS);
            if (payload.page === 1 && activeRes) {
              chunksBeforePage1 = activeRes.chunks.length;
            }
            ipcCalls.push(payload);
            const pageResult = view.query(payload, 93000);
            assert.ok('cycleIds' in pageResult);
            assert.deepEqual(pageResult.cycleIds, []);
            assert.equal('cycleOptionsInfo' in pageResult, false);
            return pageResult;
          },
        },
      },
    });

    const csvRes = createStreamRes();
    activeRes = csvRes;
    await app.handlers['GET /api/:exchange/regime/fills/export'](
      { params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC', format: 'csv' }, body: {} },
      csvRes,
    );
    assert.equal(csvRes.statusCode, 200);
    assert.equal(csvRes.ended, true);
    assert.equal(csvRes.destroyed, false);
    assert.ok(chunksBeforePage1 >= 2, 'header and page 0 stream before page 1 is requested');
    assert.equal(csvRes.headers['content-type'], 'text/csv; charset=utf-8');
    assert.match(csvRes.headers['content-disposition'], /^attachment; filename="transactions-coinbase-BTC-USDC-\d{4}-\d{2}-\d{2}\.csv"$/);
    assert.equal(ipcCalls.length, 3);
    assert.equal(ipcCalls[0].page, 0);
    assert.equal(ipcCalls[0].pageSize, EXPORT_PAGE_SIZE);
    assert.equal(ipcCalls[0].exportMode, true);
    assert.equal(ipcCalls[0].revision, undefined);
    assert.equal(ipcCalls[1].page, 1);
    assert.equal(ipcCalls[1].pageSize, EXPORT_PAGE_SIZE);
    assert.equal(ipcCalls[1].exportMode, true);
    assert.equal(ipcCalls[1].revision, 'rev-1');
    assert.equal(ipcCalls[2].page, 2);
    assert.equal(ipcCalls[2].revision, 'rev-1');

    const lines = csvRes.text().trimEnd().split('\r\n');
    assert.equal(lines[0], CSV_COLUMNS.join(','));
    assert.equal(lines.length, 2501);
    assert.ok(lines.some(line => line.includes("'=EVIL-ORDER")), 'formula prefix neutralized in exported CSV');

    ipcCalls.length = 0;
    chunksBeforePage1 = 0;
    const jsonRes = createStreamRes();
    activeRes = jsonRes;
    await app.handlers['GET /api/:exchange/regime/fills/export'](
      { params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC', format: 'json', side: 'buy', search: '94f2' }, body: {} },
      jsonRes,
    );
    assert.equal(jsonRes.statusCode, 200);
    assert.equal(jsonRes.ended, true);
    assert.equal(jsonRes.destroyed, false);
    assert.ok(chunksBeforePage1 >= 2, 'JSON preamble and page 0 stream before page 1 is requested');
    assert.equal(jsonRes.headers['content-type'], 'application/json; charset=utf-8');
    assert.match(jsonRes.headers['content-disposition'], /^attachment; filename="transactions-coinbase-BTC-USDC-\d{4}-\d{2}-\d{2}\.json"$/);
    const parsed = JSON.parse(jsonRes.text());
    assert.equal(parsed.exchange, 'coinbase');
    assert.equal(parsed.pair, 'BTC-USDC');
    assert.equal(parsed.revision, 'rev-1');
    assert.equal(parsed.filters.side, 'buy');
    assert.equal(parsed.filters.search, '94f2');
    // 1,250 buys total, minus index 0 ('=EVIL-ORDER') -> 1,249 matching buys across 2 pages (1,000 + 249).
    assert.equal(parsed.total, 1249);
    assert.equal(parsed.fills.length, 1249);
    assert.equal(ipcCalls.length, 2);
  });

  it('aborts the stream on mid-export 409 STALE_FILL_REVISION or IPC error after headers are sent', async () => {
    setupFsMocks();
    let revision = 'rev-1';
    const view = createTransactionsReadView(() => makeFills(1500), () => revision, 'BTC');
    let calls = 0;
    const app = createFakeApp();
    registerRegimeRoutes(app, {
      exchangeIPCMap: {
        coinbase: {
          request: async (_channel, payload) => {
            calls++;
            if (payload.page === 1) revision = 'rev-2'; // Mutate ledger before page 1 is read
            return view.query(payload, 93000);
          },
        },
      },
    });

    const jsonRes = createStreamRes();
    await app.handlers['GET /api/:exchange/regime/fills/export'](
      { params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC', format: 'json' }, body: {} },
      jsonRes,
    );
    assert.equal(calls, 2);
    assert.equal(jsonRes.headersSent, true);
    assert.equal(jsonRes.destroyed, true);
    assert.equal(jsonRes.ended, false);
    assert.equal(jsonRes.body, null);
    assert.ok(!jsonRes.text().endsWith(']}'), 'aborted JSON stream must not write closing trailer');

    // Mid-stream IPC disconnect on CSV export also destroys the response cleanly.
    const appDisconnect = createFakeApp();
    registerRegimeRoutes(appDisconnect, {
      exchangeIPCMap: {
        coinbase: {
          request: async (_channel, payload) => {
            if (payload.page === 1) {
              return { success: false, statusCode: 503, error: 'Engine unavailable' };
            }
            return {
              fills: makeFills(1000),
              pageInfo: { page: 0, pageCount: 2, total: 1500 },
              summary: { totalBuys: 750, totalSells: 750 },
              revision: 'rev-1',
            };
          },
        },
      },
    });
    const csvRes = createStreamRes();
    await appDisconnect.handlers['GET /api/:exchange/regime/fills/export'](
      { params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC', format: 'csv' }, body: {} },
      csvRes,
    );
    assert.equal(csvRes.headersSent, true);
    assert.equal(csvRes.destroyed, true);
    assert.equal(csvRes.ended, false);
    assert.equal(csvRes.body, null);

    // Pre-header failure on page 0 still returns structured HTTP JSON error.
    const appPage0Fail = createFakeApp();
    registerRegimeRoutes(appPage0Fail, {
      exchangeIPCMap: {
        coinbase: {
          request: async () => ({ success: false, statusCode: 503, error: 'Engine unavailable' }),
        },
      },
    });
    const failRes = createStreamRes();
    await appPage0Fail.handlers['GET /api/:exchange/regime/fills/export'](
      { params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC', format: 'csv' }, body: {} },
      failRes,
    );
    assert.equal(failRes.statusCode, 503);
    assert.equal(failRes.destroyed, false);
    assert.equal(failRes.ended, true);
    assert.equal(failRes.body.success, false);
  });

  it('keeps public GET /api/:exchange/regime/fills capped at 100 rows and ignores untrusted exportMode', async () => {
    setupFsMocks();
    const view = createTransactionsReadView(() => makeFills(250), () => 'rev-cap', 'BTC');
    /** @type {Map<string, Function>} */
    const ipcHandlers = new Map();
    registerRegimeIpcHandlers({ onRequest: (ch, fn) => ipcHandlers.set(ch, fn) }, {
      regimeEngines: new Map(),
      fundKey: (ex, p) => `${ex}:${p}`,
      resolvePair: (_ex, p) => p || 'BTC-USDC',
      getStandaloneLedger: () => ({ getFillPage: (q, price) => view.query(q, price) }),
      getMarketDataService: () => ({ getMarketState: () => ({ lastPrice: 93000 }) }),
      parseFillsQuery,
    });
    const ipcFillsHandler = ipcHandlers.get(IPC_CHANNELS.REGIME_FILLS);
    assert.ok(ipcFillsHandler);

    const app = createFakeApp();
    registerRegimeRoutes(app, {
      exchangeIPCMap: {
        coinbase: {
          request: async (channel, payload, exchange, pair) => {
            assert.equal(channel, IPC_CHANNELS.REGIME_FILLS);
            return ipcFillsHandler(payload, exchange, pair);
          },
        },
      },
    });

    const publicRes = createStreamRes();
    await app.handlers['GET /api/:exchange/regime/fills'](
      {
        params: { exchange: 'coinbase' },
        query: { pair: 'BTC-USDC', paged: 'true', pageSize: '1000', exportMode: 'true' },
        body: {},
      },
      publicRes,
    );
    assert.equal(publicRes.statusCode, 200);
    assert.equal(publicRes.body.fills.length, 100);
    assert.equal(publicRes.body.pageInfo.pageCount, 3);
    assert.ok(publicRes.body.cycleIds.length > 0, 'public /fills retains cycleIds contract');

    // Direct IPC call with string exportMode: 'true' is also clamped to 100.
    const stringMode = await ipcFillsHandler(
      { paged: true, pageSize: 1000, exportMode: 'true' },
      'coinbase',
      'BTC-USDC',
    );
    assert.equal(stringMode.fills.length, 100);
    assert.equal(stringMode.pageInfo.pageCount, 3);
  });

  it('returns HTTP 400 on invalid export query parameters without calling IPC', async () => {
    setupFsMocks();
    let ipcCalled = false;
    const app = createFakeApp();
    registerRegimeRoutes(app, {
      exchangeIPCMap: {
        coinbase: {
          request: async () => { ipcCalled = true; return {}; },
        },
      },
    });
    const res = createStreamRes();
    await app.handlers['GET /api/:exchange/regime/fills/export'](
      { params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC', format: 'pdf' }, body: {} },
      res,
    );
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.success, false);
    assert.equal(ipcCalled, false);
  });

  it('pins page-0 holdback valuation price across 1,001 sells when live price shifts 80 -> 40 mid-export', async () => {
    setupFsMocks();
    const sells = Array.from({ length: 1001 }, (_, i) => ({
      tradeId: `trd-sell-${String(i).padStart(4, '0')}`,
      orderId: `ord-sell-${String(i).padStart(4, '0')}`,
      timestamp: Date.UTC(2026, 11, 1) + i * 60_000,
      cycleId: 'cyc-holdback',
      side: 'sell',
      size: 1,
      price: 100,
      quoteAmount: 100,
      fee: 0,
      netFee: 0,
      feeAsset: 'USDC',
      bodyHoldbackAsset: 0.5,
      pnl: 10,
    }));
    const view = createTransactionsReadView(() => sells, () => 'rev-pinned', 'BTC');

    const createAppWithPriceSequence = (prices) => {
      let idx = 0;
      const app = createFakeApp();
      registerRegimeRoutes(app, {
        exchangeIPCMap: {
          coinbase: {
            request: async (_channel, payload) => {
              const price = prices[Math.min(idx++, prices.length - 1)];
              return view.query(payload, price);
            },
          },
        },
      });
      return app;
    };

    // JSON export: page 0 at price 80, page 1 at price 40 -> all 1,001 rows valued at 80 (sum 40040 === summary 40040).
    const jsonRes = createStreamRes();
    await createAppWithPriceSequence([80, 40]).handlers['GET /api/:exchange/regime/fills/export'](
      { params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC', format: 'json', side: 'sell' }, body: {} },
      jsonRes,
    );
    assert.equal(jsonRes.statusCode, 200);
    const parsed = JSON.parse(jsonRes.text());
    assert.equal(parsed.fills.length, 1001);
    const rowHoldbackSum = parsed.fills.reduce((sum, row) => sum + row.holdbackValue, 0);
    assert.equal(parsed.summary.totalHoldbackValue, 40040);
    assert.equal(rowHoldbackSum, 40040);
    assert.equal(parsed.fills[1000].holdbackValue, 40);

    // CSV export: same price shift 80 -> 40 -> every exported CSV row has holdbackValue = 40 (sum 40040).
    const csvRes = createStreamRes();
    await createAppWithPriceSequence([80, 40]).handlers['GET /api/:exchange/regime/fills/export'](
      { params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC', format: 'csv', side: 'sell' }, body: {} },
      csvRes,
    );
    assert.equal(csvRes.statusCode, 200);
    const csvLines = csvRes.text().trimEnd().split('\r\n');
    assert.equal(csvLines.length, 1002);
    const holdbackValIdx = CSV_COLUMNS.indexOf('holdbackValue');
    const csvHoldbackSum = csvLines.slice(1).reduce((sum, line) => sum + Number(line.split(',')[holdbackValIdx]), 0);
    assert.equal(csvHoldbackSum, 40040);

    // Page 0 without a live price (null) followed by price 40 on page 1 -> all rows stay null matching summary.
    const nullPriceRes = createStreamRes();
    await createAppWithPriceSequence([null, 40]).handlers['GET /api/:exchange/regime/fills/export'](
      { params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC', format: 'json', side: 'sell' }, body: {} },
      nullPriceRes,
    );
    const nullParsed = JSON.parse(nullPriceRes.text());
    assert.equal(nullParsed.summary.totalHoldbackValue, null);
    assert.ok(nullParsed.fills.every(row => row.holdbackValue === null));
  });

  it('completes CSV export without throwing when a fill contains a malformed legacy timestamp 1e20', async () => {
    setupFsMocks();
    const fills = [
      {
        tradeId: 'trd-legacy',
        orderId: 'ord-legacy',
        timestamp: 1e20,
        cycleId: 'cyc-0',
        side: 'buy',
        size: 0.01,
        price: 90000,
        quoteAmount: 900,
        fee: 0.5,
        netFee: 0.5,
        feeAsset: 'USDC',
      },
    ];
    const view = createTransactionsReadView(() => fills, () => 'rev-legacy', 'BTC');
    const app = createFakeApp();
    registerRegimeRoutes(app, {
      exchangeIPCMap: {
        coinbase: {
          request: async (_channel, payload) => view.query(payload, 90000),
        },
      },
    });
    const res = createStreamRes();
    await app.handlers['GET /api/:exchange/regime/fills/export'](
      { params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC', format: 'csv' }, body: {} },
      res,
    );
    assert.equal(res.statusCode, 200);
    const lines = res.text().trimEnd().split('\r\n');
    assert.equal(lines.length, 2);
    assert.ok(lines[1].startsWith('100000000000000000000,ord-legacy,'));
  });

  it('pauses IPC page fetching while backpressured until drain and cleans up listeners', async () => {
    setupFsMocks();
    const view = createTransactionsReadView(() => makeFills(2500), () => 'rev-bp', 'BTC');
    /** @type {number[]} */
    const fetchedPages = [];
    const app = createFakeApp();
    registerRegimeRoutes(app, {
      exchangeIPCMap: {
        coinbase: {
          request: async (channel, payload) => {
            assert.equal(channel, IPC_CHANNELS.REGIME_FILLS);
            fetchedPages.push(payload.page);
            return view.query(payload, 93000);
          },
        },
      },
    });
    const flush = () => new Promise(resolve => setImmediate(resolve));

    // CSV: return false on the first write (header) and on page 1 write (index 2).
    const csvRes = createStreamRes({ writeReturn: (_chunk, idx) => idx !== 0 && idx !== 2 });
    const csvDone = app.handlers['GET /api/:exchange/regime/fills/export'](
      { params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC', format: 'csv' }, body: {} },
      csvRes,
    );
    await flush();
    assert.deepEqual(fetchedPages, [0], 'page 1 must not be fetched while first write is backpressured');
    assert.equal(csvRes.chunks.length, 1);
    assert.equal(csvRes.listenerCount('drain'), 1);
    assert.equal(csvRes.listenerCount('close'), 1);
    assert.equal(csvRes.listenerCount('error'), 1);

    csvRes.emit('drain');
    await flush();
    assert.deepEqual(fetchedPages, [0, 1], 'page 2 must not be fetched while page 1 write is backpressured');
    assert.equal(csvRes.chunks.length, 3);
    assert.equal(csvRes.listenerCount('drain'), 1);
    assert.equal(csvRes.listenerCount('close'), 1);
    assert.equal(csvRes.listenerCount('error'), 1);

    csvRes.emit('drain');
    await csvDone;
    assert.deepEqual(fetchedPages, [0, 1, 2]);
    assert.equal(csvRes.ended, true);
    assert.equal(csvRes.destroyed, false);
    assert.equal(csvRes.listenerCount('drain'), 0);
    assert.equal(csvRes.listenerCount('close'), 0);
    assert.equal(csvRes.listenerCount('error'), 0);
    assert.equal(csvRes.text().trimEnd().split('\r\n').length, 2501);

    // JSON: return false on page 0 rows write (index 1).
    fetchedPages.length = 0;
    const jsonRes = createStreamRes({ writeReturn: (_chunk, idx) => idx !== 1 });
    const jsonDone = app.handlers['GET /api/:exchange/regime/fills/export'](
      { params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC', format: 'json' }, body: {} },
      jsonRes,
    );
    await flush();
    assert.deepEqual(fetchedPages, [0], 'page 1 must not be fetched while JSON page 0 write is backpressured');
    assert.equal(jsonRes.listenerCount('drain'), 1);

    jsonRes.emit('drain');
    await jsonDone;
    assert.deepEqual(fetchedPages, [0, 1, 2]);
    assert.equal(jsonRes.ended, true);
    assert.equal(jsonRes.listenerCount('drain'), 0);
    assert.equal(jsonRes.listenerCount('close'), 0);
    assert.equal(jsonRes.listenerCount('error'), 0);
    assert.equal(JSON.parse(jsonRes.text()).fills.length, 2500);
  });

  it('aborts cleanly and removes listeners on connection close or error while backpressured', async () => {
    setupFsMocks();
    const view = createTransactionsReadView(() => makeFills(2500), () => 'rev-abort', 'BTC');
    /** @type {number[]} */
    const fetchedPages = [];
    const app = createFakeApp();
    registerRegimeRoutes(app, {
      exchangeIPCMap: {
        coinbase: {
          request: async (_channel, payload) => {
            fetchedPages.push(payload.page);
            return view.query(payload, 93000);
          },
        },
      },
    });
    const flush = () => new Promise(resolve => setImmediate(resolve));

    // Close event while backpressured stops before fetching page 1.
    const closeRes = createStreamRes({ writeReturn: (_chunk, idx) => idx !== 1 });
    const closeDone = app.handlers['GET /api/:exchange/regime/fills/export'](
      { params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC', format: 'csv' }, body: {} },
      closeRes,
    );
    await flush();
    assert.deepEqual(fetchedPages, [0]);
    closeRes.closed = true;
    closeRes.emit('close');
    await closeDone;
    assert.deepEqual(fetchedPages, [0], 'subsequent pages must not be fetched after client close');
    assert.equal(closeRes.ended, false);
    assert.equal(closeRes.listenerCount('drain'), 0);
    assert.equal(closeRes.listenerCount('close'), 0);
    assert.equal(closeRes.listenerCount('error'), 0);

    // Error event while backpressured stops cleanly without writing closing JSON trailer.
    fetchedPages.length = 0;
    const errRes = createStreamRes({ writeReturn: (_chunk, idx) => idx !== 1 });
    const errDone = app.handlers['GET /api/:exchange/regime/fills/export'](
      { params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC', format: 'json' }, body: {} },
      errRes,
    );
    await flush();
    assert.deepEqual(fetchedPages, [0]);
    errRes.emit('error', new Error('ECONNRESET'));
    await errDone;
    assert.deepEqual(fetchedPages, [0], 'subsequent pages must not be fetched after stream error');
    assert.equal(errRes.ended, false);
    assert.ok(!errRes.text().endsWith(']}'), 'errored JSON stream must not write closing trailer');
    assert.equal(errRes.listenerCount('drain'), 0);
    assert.equal(errRes.listenerCount('close'), 0);
    assert.equal(errRes.listenerCount('error'), 0);
  });
});
