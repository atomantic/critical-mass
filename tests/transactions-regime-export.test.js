// @ts-check
const { describe, it, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const configUtils = require('../src/config/config-utils');
const { IPC_CHANNELS } = require('../src/ipc/ipc-protocol');
const { createTransactionsReadView } = require('../src/ledger/transactions-regime-query');
const {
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

const createStreamRes = () => {
  /** @type {Record<string, string>} */
  const headers = {};
  const chunks = [];
  return {
    statusCode: 200,
    headers,
    body: null,
    chunks,
    ended: false,
    status(code) { this.statusCode = code; return this; },
    setHeader(name, value) { headers[name.toLowerCase()] = String(value); },
    json(payload) { this.body = payload; this.ended = true; return this; },
    write(chunk) { chunks.push(String(chunk)); return true; },
    end(chunk) {
      if (chunk !== undefined) chunks.push(String(chunk));
      this.ended = true;
      return this;
    },
    text() { return chunks.join(''); },
  };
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

  it('streams all 250 filtered rows across bounded 100-row IPC pages in CSV and JSON', async () => {
    setupFsMocks();
    const view = createTransactionsReadView(() => makeFills(250), () => 'rev-1', 'BTC');
    /** @type {Array<Record<string, unknown>>} */
    const ipcCalls = [];
    const app = createFakeApp();
    registerRegimeRoutes(app, {
      exchangeIPCMap: {
        coinbase: {
          request: async (channel, payload) => {
            assert.equal(channel, IPC_CHANNELS.REGIME_FILLS);
            ipcCalls.push(payload);
            return view.query(payload, 93000);
          },
        },
      },
    });

    const csvRes = createStreamRes();
    await app.handlers['GET /api/:exchange/regime/fills/export'](
      { params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC', format: 'csv' }, body: {} },
      csvRes,
    );
    assert.equal(csvRes.statusCode, 200);
    assert.equal(csvRes.headers['content-type'], 'text/csv; charset=utf-8');
    assert.match(csvRes.headers['content-disposition'], /^attachment; filename="transactions-coinbase-BTC-USDC-\d{4}-\d{2}-\d{2}\.csv"$/);
    assert.equal(ipcCalls.length, 3);
    assert.equal(ipcCalls[0].page, 0);
    assert.equal(ipcCalls[0].pageSize, 100);
    assert.equal(ipcCalls[0].revision, undefined);
    assert.equal(ipcCalls[1].page, 1);
    assert.equal(ipcCalls[1].revision, 'rev-1');
    assert.equal(ipcCalls[2].page, 2);
    assert.equal(ipcCalls[2].revision, 'rev-1');

    const lines = csvRes.text().trimEnd().split('\r\n');
    assert.equal(lines[0], CSV_COLUMNS.join(','));
    assert.equal(lines.length, 251);
    assert.ok(lines.some(line => line.includes("'=EVIL-ORDER")), 'formula prefix neutralized in exported CSV');

    ipcCalls.length = 0;
    const jsonRes = createStreamRes();
    await app.handlers['GET /api/:exchange/regime/fills/export'](
      { params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC', format: 'json', side: 'buy', search: '94f2' }, body: {} },
      jsonRes,
    );
    assert.equal(jsonRes.statusCode, 200);
    assert.equal(jsonRes.headers['content-type'], 'application/json; charset=utf-8');
    assert.match(jsonRes.headers['content-disposition'], /^attachment; filename="transactions-coinbase-BTC-USDC-\d{4}-\d{2}-\d{2}\.json"$/);
    const parsed = JSON.parse(jsonRes.text());
    assert.equal(parsed.exchange, 'coinbase');
    assert.equal(parsed.pair, 'BTC-USDC');
    assert.equal(parsed.revision, 'rev-1');
    assert.equal(parsed.filters.side, 'buy');
    assert.equal(parsed.filters.search, '94f2');
    // 125 buys total, minus index 0 ('=EVIL-ORDER') -> 124 matching buys across 2 pages.
    assert.equal(parsed.total, 124);
    assert.equal(parsed.fills.length, 124);
    assert.equal(ipcCalls.length, 2);
  });

  it('restarts once on 409 STALE_FILL_REVISION mid-export and returns 409 if revision changes again', async () => {
    setupFsMocks();
    let revision = 'rev-1';
    const view = createTransactionsReadView(() => makeFills(150), () => revision, 'BTC');
    let calls = 0;
    const app = createFakeApp();
    registerRegimeRoutes(app, {
      exchangeIPCMap: {
        coinbase: {
          request: async (_channel, payload) => {
            calls++;
            if (calls === 2) revision = 'rev-2'; // Mutate ledger before page 1 is read
            return view.query(payload);
          },
        },
      },
    });

    const res = createStreamRes();
    await app.handlers['GET /api/:exchange/regime/fills/export'](
      { params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC', format: 'json' }, body: {} },
      res,
    );
    assert.equal(res.statusCode, 200);
    const parsed = JSON.parse(res.text());
    assert.equal(parsed.revision, 'rev-2');
    assert.equal(parsed.fills.length, 150);
    assert.equal(calls, 4); // attempt 1: page 0 + page 1 (409); attempt 2: page 0 + page 1 (ok)

    // Always stale on page 1 -> fails cleanly with HTTP 409 after 1 retry.
    const appAlwaysStale = createFakeApp();
    let revCounter = 0;
    registerRegimeRoutes(appAlwaysStale, {
      exchangeIPCMap: {
        coinbase: {
          request: async (_channel, payload) => {
            if (payload.page === 1) {
              return { success: false, statusCode: 409, code: 'STALE_FILL_REVISION', error: 'Fill history changed' };
            }
            return {
              fills: makeFills(100),
              pageInfo: { page: 0, pageCount: 2, total: 150 },
              summary: { totalBuys: 75, totalSells: 75 },
              revision: `rev-${++revCounter}`,
            };
          },
        },
      },
    });
    const staleRes = createStreamRes();
    await appAlwaysStale.handlers['GET /api/:exchange/regime/fills/export'](
      { params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC', format: 'csv' }, body: {} },
      staleRes,
    );
    assert.equal(staleRes.statusCode, 409);
    assert.equal(staleRes.body.code, 'STALE_FILL_REVISION');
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

  it('pins page-0 holdback valuation price across 101 sells when live price shifts 80 -> 40 mid-export', async () => {
    setupFsMocks();
    const sells = Array.from({ length: 101 }, (_, i) => ({
      tradeId: `trd-sell-${String(i).padStart(3, '0')}`,
      orderId: `ord-sell-${String(i).padStart(3, '0')}`,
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

    // JSON export: page 0 at price 80, page 1 at price 40 -> all 101 rows valued at 80 (sum 4040 === summary 4040).
    const jsonRes = createStreamRes();
    await createAppWithPriceSequence([80, 40]).handlers['GET /api/:exchange/regime/fills/export'](
      { params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC', format: 'json', side: 'sell' }, body: {} },
      jsonRes,
    );
    assert.equal(jsonRes.statusCode, 200);
    const parsed = JSON.parse(jsonRes.text());
    assert.equal(parsed.fills.length, 101);
    const rowHoldbackSum = parsed.fills.reduce((sum, row) => sum + row.holdbackValue, 0);
    assert.equal(parsed.summary.totalHoldbackValue, 4040);
    assert.equal(rowHoldbackSum, 4040);
    assert.equal(parsed.fills[100].holdbackValue, 40);

    // CSV export: same price shift 80 -> 40 -> every exported CSV row has holdbackValue = 40 (sum 4040).
    const csvRes = createStreamRes();
    await createAppWithPriceSequence([80, 40]).handlers['GET /api/:exchange/regime/fills/export'](
      { params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC', format: 'csv', side: 'sell' }, body: {} },
      csvRes,
    );
    assert.equal(csvRes.statusCode, 200);
    const csvLines = csvRes.text().trimEnd().split('\r\n');
    assert.equal(csvLines.length, 102);
    const holdbackValIdx = CSV_COLUMNS.indexOf('holdbackValue');
    const csvHoldbackSum = csvLines.slice(1).reduce((sum, line) => sum + Number(line.split(',')[holdbackValIdx]), 0);
    assert.equal(csvHoldbackSum, 4040);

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
});
