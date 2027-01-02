// @ts-check
/**
 * GET /api/exchanges must survive one fund's corrupt regime-state.json (#2529).
 * The UI bootstraps from this endpoint, so a single damaged fund must not turn
 * the whole listing into a 500. Healthy funds keep their real lifecycle and the
 * damaged fund reports lifecycle 'unknown' with a stateError message.
 */
const { describe, it, beforeEach, afterEach, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { supportConfigDescriptors } = require('./helpers/config-fs-descriptors');

const pathsModule = require('../src/config/paths');
const originalDataDir = pathsModule.DATA_DIR;
const configDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'exch-corrupt-config-'));
pathsModule.DATA_DIR = configDataDir;
const configUtils = require('../src/config/config-utils');
const regimeStateStore = require('../src/regime/regime-state-store');
const fundStateStorage = require('../src/storage/fund-state-storage');
const fundPaths = require('../src/config/fund-paths');
const registerExchangeRoutes = require('../src/routes/exchange-routes');
const { createFakeApp } = require('./helpers/route-harness');

const BASE_CONFIG_FILE = path.join(__dirname, '..', 'config.json');
const USER_CONFIG_FILE = path.join(configDataDir, 'config.json');

const realFs = {
  existsSync: fs.existsSync.bind(fs),
  readFileSync: fs.readFileSync.bind(fs),
  writeFileSync: fs.writeFileSync.bind(fs),
  statSync: fs.statSync.bind(fs),
  renameSync: fs.renameSync.bind(fs),
  mkdirSync: fs.mkdirSync.bind(fs),
  rmSync: fs.rmSync.bind(fs),
};

const BASE_CONFIG = {
  exchanges: {
    coinbase: {
      pairs: {
        'BTC-USDC': { productId: 'BTC-USDC', enabled: true, dryRun: false },
        'ETH-USDC': { productId: 'ETH-USDC', enabled: true, dryRun: false },
      },
    },
  },
};

// Config I/O is served from memory; everything else falls through to real fs.
const setupConfigFsMocks = (base) => {
  let userData = null;
  configUtils._resetConfigCacheForTests();
  mock.method(fs, 'existsSync', (filePath) => {
    if (filePath === BASE_CONFIG_FILE) return base !== null;
    if (filePath === USER_CONFIG_FILE) return userData !== null;
    return realFs.existsSync(filePath);
  });
  mock.method(fs, 'readFileSync', (filePath, ...rest) => {
    if (filePath === USER_CONFIG_FILE && userData !== null) return JSON.stringify(userData);
    if (filePath === BASE_CONFIG_FILE && base !== null) return JSON.stringify(base);
    return realFs.readFileSync(filePath, ...rest);
  });
  let mtime = 0;
  mock.method(fs, 'statSync', (filePath) => {
    if (filePath === USER_CONFIG_FILE && userData !== null) return { mtimeMs: ++mtime, mode: 0o600 };
    if (filePath === BASE_CONFIG_FILE && base !== null) return { mtimeMs: ++mtime, mode: 0o600 };
    return realFs.statSync(filePath);
  });
  mock.method(fs, 'writeFileSync', (filePath, data, ...rest) => {
    if (filePath === USER_CONFIG_FILE || String(filePath).startsWith(USER_CONFIG_FILE + '.')) {
      userData = JSON.parse(data);
      configUtils._resetConfigCacheForTests();
      return;
    }
    return realFs.writeFileSync(filePath, data, ...rest);
  });
  mock.method(fs, 'renameSync', (from, to) => {
    if (to === USER_CONFIG_FILE || String(to).startsWith(USER_CONFIG_FILE)) return;
    return realFs.renameSync(from, to);
  });
  mock.method(fs, 'mkdirSync', (dir, ...rest) => {
    if (String(dir) === path.dirname(USER_CONFIG_FILE)) return;
    return realFs.mkdirSync(dir, ...rest);
  });
  supportConfigDescriptors(USER_CONFIG_FILE);
};

const invokeGet = async (app, route) => {
  const res = { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(p) { this.body = p; return this; } };
  await app.handlers[route]({ body: {}, params: {}, query: {} }, res);
  return res;
};

let tempRoot;
const originalGetExchangeDataDir = fundPaths.getExchangeDataDir;
const fundDir = (pair) => path.join(tempRoot, 'coinbase', pair);

const writeRegimeStateFile = (pair, contents) => {
  const dir = fundDir(pair);
  realFs.mkdirSync(dir, { recursive: true });
  realFs.writeFileSync(path.join(dir, 'regime-state.json'), contents);
};

const setup = () => {
  setupConfigFsMocks(BASE_CONFIG);
  const app = createFakeApp();
  registerExchangeRoutes(app, {
    exchangeIPCMap: { coinbase: { request: () => Promise.resolve({ success: true }), isConnected: () => true } },
  });
  return app;
};

describe('GET /api/exchanges with a corrupt fund state file', () => {
  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'exch-corrupt-state-'));
    fundPaths.getExchangeDataDir = (exchange) => {
      const dir = path.join(tempRoot, exchange);
      realFs.mkdirSync(dir, { recursive: true });
      return dir;
    };
    regimeStateStore.evictFundRegimeStateReadOnly('coinbase', 'BTC-USDC');
    regimeStateStore.evictFundRegimeStateReadOnly('coinbase', 'ETH-USDC');
  });

  afterEach(() => {
    mock.restoreAll();
    fundPaths.getExchangeDataDir = originalGetExchangeDataDir;
    if (tempRoot) realFs.rmSync(tempRoot, { recursive: true, force: true });
  });

  after(() => {
    pathsModule.DATA_DIR = originalDataDir;
    fs.rmSync(configDataDir, { recursive: true, force: true });
  });

  it('returns 200 with healthy funds intact and the corrupt fund marked unknown', async () => {
    writeRegimeStateFile('BTC-USDC', '{ this is not json');
    writeRegimeStateFile('ETH-USDC', JSON.stringify({ position: { lifecycle: 'draining' }, regime: {} }));
    const app = setup();

    const res = await invokeGet(app, 'GET /api/exchanges');

    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    const btc = res.body.exchanges.find((f) => f.pair === 'BTC-USDC');
    const eth = res.body.exchanges.find((f) => f.pair === 'ETH-USDC');
    assert.equal(btc.lifecycle, 'unknown');
    assert.match(btc.stateError, /corrupted or unreadable/);
    assert.equal(eth.lifecycle, 'draining');
    assert.equal(eth.stateError, null);
    assert.ok(!('regimeEnabled' in eth), 'the retired Ready marker is no longer reported (#2639)');
  });

  it('serves repeated healthy listings from the stat-keyed read-only cache', async () => {
    writeRegimeStateFile('ETH-USDC', JSON.stringify({ position: { lifecycle: 'active' }, regime: {} }));
    writeRegimeStateFile('BTC-USDC', JSON.stringify({ position: { lifecycle: 'active' }, regime: {} }));
    const app = setup();
    const readSpy = mock.method(fs.promises, 'readFile');
    const syncReadSpy = mock.method(fs, 'readFileSync');
    const stateReads = () => readSpy.mock.calls
      .filter((call) => String(call.arguments[0]).endsWith('regime-state.json')).length;
    const syncStateReads = () => syncReadSpy.mock.calls
      .filter((call) => String(call.arguments[0]).endsWith('regime-state.json')).length;

    await invokeGet(app, 'GET /api/exchanges');
    const readsAfterFirst = stateReads();
    assert.equal(readsAfterFirst, 2, 'first listing reads each fund state file once');
    assert.equal(syncStateReads(), 0, 'listing must not use sync readFileSync for regime-state.json');
    await invokeGet(app, 'GET /api/exchanges');

    assert.equal(stateReads() - readsAfterFirst, 0, 'second listing must not re-read unchanged state files');
    assert.equal(syncStateReads(), 0, 'second listing must not use sync readFileSync for regime-state.json');
  });
});
