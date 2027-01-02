// @ts-check
/**
 * Fault isolation and dry-run reads for the fund routes (issue #3003):
 * - GET /api/exchanges reads paper state via dryRunState.peekStateAsync for dry-run funds.
 * - POST /api/:exchange/funds maps only validation/conflict errors to 4xx and
 *   rethrows I/O failures so errorMiddleware answers 500.
 */
const { describe, it, beforeEach, afterEach, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { supportConfigDescriptors } = require('./helpers/config-fs-descriptors');

const pathsModule = require('../src/config/paths');
const originalDataDir = pathsModule.DATA_DIR;
const configDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'exch-fault-config-'));
pathsModule.DATA_DIR = configDataDir;
const configUtils = require('../src/config/config-utils');
const dryRunState = require('../src/engine/dry-run-state');
const fundPaths = require('../src/config/fund-paths');
const registerExchangeRoutes = require('../src/routes/exchange-routes');
const { createFakeApp, invoke } = require('./helpers/route-harness');

const BASE_CONFIG_FILE = path.join(__dirname, '..', 'config.json');
const USER_CONFIG_FILE = path.join(configDataDir, 'config.json');
const realFs = {
  existsSync: fs.existsSync.bind(fs),
  readFileSync: fs.readFileSync.bind(fs),
  writeFileSync: fs.writeFileSync.bind(fs),
  statSync: fs.statSync.bind(fs),
  openSync: fs.openSync.bind(fs),
  renameSync: fs.renameSync.bind(fs),
  mkdirSync: fs.mkdirSync.bind(fs),
  rmSync: fs.rmSync.bind(fs),
};

const BASE_CONFIG = {
  exchanges: {
    coinbase: {
      pairs: {
        'BTC-USDC': { productId: 'BTC-USDC', enabled: true, dryRun: true },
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
  mock.method(fs, 'statSync', (filePath, ...rest) => {
    if (filePath === USER_CONFIG_FILE && userData !== null) return { mtimeMs: ++mtime, mode: 0o600 };
    if (filePath === BASE_CONFIG_FILE && base !== null) return { mtimeMs: ++mtime, mode: 0o600 };
    return realFs.statSync(filePath, ...rest);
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

let tempRoot;
const originalGetExchangeDataDir = fundPaths.getExchangeDataDir;

const setup = () => {
  setupConfigFsMocks(BASE_CONFIG);
  const app = createFakeApp();
  registerExchangeRoutes(app, {
    exchangeIPCMap: { coinbase: { request: () => Promise.resolve({ success: true }), isConnected: () => true } },
  });
  return app;
};

describe('GET /api/exchanges reads dry-run state for dry-run funds', () => {
  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'exch-fault-state-'));
    fundPaths.getExchangeDataDir = (exchange) => {
      const dir = path.join(tempRoot, exchange);
      realFs.mkdirSync(dir, { recursive: true });
      return dir;
    };
  });

  afterEach(() => {
    mock.restoreAll();
    fundPaths.getExchangeDataDir = originalGetExchangeDataDir;
    if (tempRoot) realFs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('reports the paper lifecycle from peekStateAsync for a dry-run fund, not the live file', async () => {
    const app = setup();
    const peeked = [];
    mock.method(dryRunState, 'peekStateAsync', async (exchange, pair) => {
      peeked.push(`${exchange}/${pair}`);
      return pair === 'BTC-USDC'
        ? { position: { lifecycle: 'closed', lifecycleChangedAt: 42, lifecycleReason: 'paper-done' } }
        : null;
    });
    const res = await invoke(app, 'GET /api/exchanges');
    const btc = res.body.exchanges.find((fund) => fund.pair === 'BTC-USDC');
    const eth = res.body.exchanges.find((fund) => fund.pair === 'ETH-USDC');
    assert.deepEqual(peeked, ['coinbase/BTC-USDC'], 'only the dry-run fund reads peekStateAsync');
    assert.equal(btc.dryRun, true);
    assert.equal(btc.lifecycle, 'closed');
    assert.equal(btc.lifecycleChangedAt, 42);
    assert.equal(btc.lifecycleReason, 'paper-done');
    assert.equal(btc.stateError, null);
    assert.equal(eth.lifecycle, 'active', 'a live fund with no file keeps the active default');
  });

  it('lists an unreadable dry-run fund as unknown and still lists the healthy fund', async () => {
    const app = setup();
    mock.method(dryRunState, 'peekStateAsync', async (exchange, pair) => {
      if (pair === 'BTC-USDC') throw new Error('EACCES: permission denied');
      return null;
    });
    const res = await invoke(app, 'GET /api/exchanges');
    assert.equal(res.statusCode, 200);
    const btc = res.body.exchanges.find((fund) => fund.pair === 'BTC-USDC');
    const eth = res.body.exchanges.find((fund) => fund.pair === 'ETH-USDC');
    assert.ok(eth, 'the healthy fund stays in the list');
    assert.equal(btc.lifecycle, 'unknown');
    assert.match(btc.stateError, /EACCES/);
  });
});

describe('POST /api/:exchange/funds maps errors to the right status', () => {
  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'exch-fault-post-'));
    fundPaths.getExchangeDataDir = (exchange) => {
      const dir = path.join(tempRoot, exchange);
      realFs.mkdirSync(dir, { recursive: true });
      return dir;
    };
  });

  afterEach(() => {
    mock.restoreAll();
    fundPaths.getExchangeDataDir = originalGetExchangeDataDir;
    if (tempRoot) realFs.rmSync(tempRoot, { recursive: true, force: true });
  });

  const post = (app, body) => invoke(app, 'POST /api/:exchange/funds', { params: { exchange: 'coinbase' }, body });

  it('returns 409 for a duplicate pair', async () => {
    const app = setup();
    const res = await post(app, { pair: 'BTC-USDC' });
    assert.equal(res.statusCode, 409);
    assert.match(res.body.error, /already exists/);
  });

  it('returns 400 for a malformed pair', async () => {
    const app = setup();
    const res = await post(app, { pair: 'not a pair!' });
    assert.equal(res.statusCode, 400);
  });

  it('rethrows an unexpected disk error instead of masking it as a 400', async () => {
    const app = setup();
    // Fail only the exclusive temp-file create used by the durable config write.
    mock.method(fs, 'openSync', (file, flags, ...rest) => {
      if (flags === 'wx') throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      return realFs.openSync(file, flags, ...rest);
    });
    await assert.rejects(
      post(app, { pair: 'SOL-USDC' }),
      (err) => err instanceof Error && 'code' in err && err.code === 'ENOSPC',
      'the handler must reject so errorMiddleware answers 500',
    );
  });
});

after(() => {
  pathsModule.DATA_DIR = originalDataDir;
  realFs.rmSync(configDataDir, { recursive: true, force: true });
});
