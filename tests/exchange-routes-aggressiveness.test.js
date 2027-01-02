// @ts-check
/**
 * Unit tests for GET /api/exchanges aggressiveness metadata:
 * - aggressivenessLevel detected via detectPresetLevel / detectLevelByValues
 * - aggressivenessAutoFollow boolean per fund
 * Covers matched tiers, custom configs, missing regime configs, and customized global presets.
 */
const { describe, it, beforeEach, afterEach, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { supportConfigDescriptors } = require('./helpers/config-fs-descriptors');
const pathsModule = require('../src/config/paths');
const originalDataDir = pathsModule.DATA_DIR;
const configDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'exchange-routes-aggr-'));
pathsModule.DATA_DIR = configDataDir;

const configUtils = require('../src/config/config-utils');
const fundPaths = require('../src/config/fund-paths');
const { DEFAULT_AGGRESSIVENESS_PRESETS } = require('../src/config/regime-preset-contract');
const registerExchangeRoutes = require('../src/routes/exchange-routes');
const { createFakeApp, invoke } = require('./helpers/route-harness');

const BASE_CONFIG_FILE = path.join(__dirname, '..', 'config.json');
const USER_CONFIG_FILE = path.join(configDataDir, 'config.json');

const realFs = {
  existsSync: fs.existsSync.bind(fs),
  readFileSync: fs.readFileSync.bind(fs),
  statSync: fs.statSync.bind(fs),
  mkdirSync: fs.mkdirSync.bind(fs),
  rmSync: fs.rmSync.bind(fs),
};

const setupConfig = (baseConfig) => {
  configUtils._resetConfigCacheForTests();
  let mtime = 0;

  mock.method(fs, 'existsSync', (filePath) => {
    if (filePath === BASE_CONFIG_FILE) return true;
    if (filePath === USER_CONFIG_FILE) return false;
    return realFs.existsSync(filePath);
  });
  mock.method(fs, 'readFileSync', (filePath, ...rest) => {
    if (filePath === BASE_CONFIG_FILE) return JSON.stringify(baseConfig);
    return realFs.readFileSync(filePath, ...rest);
  });
  mock.method(fs, 'statSync', (filePath, ...rest) => {
    if (filePath === BASE_CONFIG_FILE) return { mtimeMs: ++mtime, mode: 0o600 };
    return realFs.statSync(filePath, ...rest);
  });
  supportConfigDescriptors(USER_CONFIG_FILE);

  const app = createFakeApp();
  registerExchangeRoutes(app, {
    exchangeIPCMap: {
      coinbase: { isConnected: () => true, request: async () => ({ success: true }) },
    },
  });
  return app;
};

describe('GET /api/exchanges aggressiveness metadata', () => {
  let tempRoot;
  const originalGetExchangeDataDir = fundPaths.getExchangeDataDir;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'exch-aggr-data-'));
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

  after(() => {
    pathsModule.DATA_DIR = originalDataDir;
    fs.rmSync(configDataDir, { recursive: true, force: true });
  });

  it('detects matched tiers, custom configs, missing regime configs, and auto-follow flags', async () => {
    const app = setupConfig({
      exchanges: {
        coinbase: {
          pairs: {
            'BTC-USDC': {
              productId: 'BTC-USDC',
              dryRun: false,
              regime: {
                ...DEFAULT_AGGRESSIVENESS_PRESETS.conservative,
                aggressiveness: 'conservative',
                aggressivenessAutoFollow: false,
              },
            },
            'ETH-USDC': {
              productId: 'ETH-USDC',
              dryRun: false,
              regime: {
                ...DEFAULT_AGGRESSIVENESS_PRESETS.moderate,
                aggressiveness: 'moderate',
                aggressivenessAutoFollow: true,
              },
            },
            'AVAX-USDC': {
              productId: 'AVAX-USDC',
              dryRun: false,
              regime: {
                ...DEFAULT_AGGRESSIVENESS_PRESETS.aggressive,
                aggressivenessAutoFollow: true,
              },
            },
            'SOL-USDC': {
              productId: 'SOL-USDC',
              dryRun: false,
              regime: {
                ...DEFAULT_AGGRESSIVENESS_PRESETS.moderate,
                kFactor: 0.77,
                aggressiveness: 'moderate',
                aggressivenessAutoFollow: false,
              },
            },
            'DOGE-USDC': {
              productId: 'DOGE-USDC',
              dryRun: true,
            },
          },
        },
      },
    });

    const res = await invoke(app, 'GET /api/exchanges');
    assert.equal(res.statusCode, 200);
    const byPair = Object.fromEntries(res.body.exchanges.map((fund) => [fund.pair, fund]));

    assert.equal(byPair['BTC-USDC'].aggressivenessLevel, 'conservative');
    assert.equal(byPair['BTC-USDC'].aggressivenessAutoFollow, false);

    assert.equal(byPair['ETH-USDC'].aggressivenessLevel, 'moderate');
    assert.equal(byPair['ETH-USDC'].aggressivenessAutoFollow, true);

    assert.equal(byPair['AVAX-USDC'].aggressivenessLevel, 'aggressive');
    assert.equal(byPair['AVAX-USDC'].aggressivenessAutoFollow, true);

    assert.equal(byPair['SOL-USDC'].aggressivenessLevel, null);
    assert.equal(byPair['SOL-USDC'].aggressivenessAutoFollow, false);

    assert.equal(byPair['DOGE-USDC'].hasRegimeConfig, false);
    assert.equal(byPair['DOGE-USDC'].aggressivenessLevel, null);
    assert.equal(byPair['DOGE-USDC'].aggressivenessAutoFollow, false);
  });

  it('matches funds against user-customized global aggressiveness presets', async () => {
    const app = setupConfig({
      global: {
        aggressivenessPresets: {
          maximum: { entryOffsetBps: 4 },
        },
      },
      exchanges: {
        coinbase: {
          pairs: {
            'LINK-USDC': {
              productId: 'LINK-USDC',
              dryRun: false,
              regime: {
                ...DEFAULT_AGGRESSIVENESS_PRESETS.maximum,
                entryOffsetBps: 4,
                aggressivenessAutoFollow: true,
              },
            },
            'UNI-USDC': {
              productId: 'UNI-USDC',
              dryRun: false,
              regime: {
                ...DEFAULT_AGGRESSIVENESS_PRESETS.maximum,
                aggressivenessAutoFollow: false,
              },
            },
          },
        },
      },
    });

    const res = await invoke(app, 'GET /api/exchanges');
    assert.equal(res.statusCode, 200);
    const byPair = Object.fromEntries(res.body.exchanges.map((fund) => [fund.pair, fund]));

    assert.equal(byPair['LINK-USDC'].aggressivenessLevel, 'maximum');
    assert.equal(byPair['LINK-USDC'].aggressivenessAutoFollow, true);
    // UNI-USDC has the shipped default entryOffsetBps (5), which no longer matches the customized maximum (4).
    assert.equal(byPair['UNI-USDC'].aggressivenessLevel, null);
    assert.equal(byPair['UNI-USDC'].aggressivenessAutoFollow, false);
  });

  it('uses configured aggressiveness for lagged auto-follow funds even when values lag or match another tier', async () => {
    const app = setupConfig({
      global: {
        aggressivenessPresets: {
          // Edited moderate preset so old moderate values no longer match moderate
          moderate: { entryOffsetBps: 14 },
        },
      },
      exchanges: {
        coinbase: {
          pairs: {
            // Auto-follow fund on moderate whose actual values lag the edited preset (detectLevelByValues === null)
            'LAG-NULL-USDC': {
              productId: 'LAG-NULL-USDC',
              dryRun: false,
              regime: {
                ...DEFAULT_AGGRESSIVENESS_PRESETS.moderate,
                aggressiveness: 'moderate',
                aggressivenessAutoFollow: true,
              },
            },
            // Auto-follow fund configured for aggressive whose actual values match conservative
            'LAG-OTHER-USDC': {
              productId: 'LAG-OTHER-USDC',
              dryRun: false,
              regime: {
                ...DEFAULT_AGGRESSIVENESS_PRESETS.conservative,
                aggressiveness: 'aggressive',
                aggressivenessAutoFollow: true,
              },
            },
            // Auto-follow fund with an invalid configured label falls back to value detection
            'BAD-LABEL-USDC': {
              productId: 'BAD-LABEL-USDC',
              dryRun: false,
              regime: {
                ...DEFAULT_AGGRESSIVENESS_PRESETS.conservative,
                aggressiveness: 'custom',
                aggressivenessAutoFollow: true,
              },
            },
            // Non-follower with stale moderate label whose values no longer match edited moderate -> null
            'NONFOLLOWER-LAG-USDC': {
              productId: 'NONFOLLOWER-LAG-USDC',
              dryRun: false,
              regime: {
                ...DEFAULT_AGGRESSIVENESS_PRESETS.moderate,
                aggressiveness: 'moderate',
                aggressivenessAutoFollow: false,
              },
            },
            // Stopped auto-follow fund (no running state file -> regimeRunning: false) still reports its configured tier
            'STOPPED-AF-USDC': {
              productId: 'STOPPED-AF-USDC',
              dryRun: false,
              regime: {
                ...DEFAULT_AGGRESSIVENESS_PRESETS.moderate,
                aggressiveness: 'moderate',
                aggressivenessAutoFollow: true,
              },
            },
          },
        },
      },
    });

    const res = await invoke(app, 'GET /api/exchanges');
    assert.equal(res.statusCode, 200);
    const byPair = Object.fromEntries(res.body.exchanges.map((fund) => [fund.pair, fund]));

    assert.equal(byPair['LAG-NULL-USDC'].aggressivenessLevel, 'moderate');
    assert.equal(byPair['LAG-NULL-USDC'].aggressivenessAutoFollow, true);

    assert.equal(byPair['LAG-OTHER-USDC'].aggressivenessLevel, 'aggressive');
    assert.equal(byPair['LAG-OTHER-USDC'].aggressivenessAutoFollow, true);

    assert.equal(byPair['BAD-LABEL-USDC'].aggressivenessLevel, 'conservative');
    assert.equal(byPair['BAD-LABEL-USDC'].aggressivenessAutoFollow, true);

    assert.equal(byPair['NONFOLLOWER-LAG-USDC'].aggressivenessLevel, null);
    assert.equal(byPair['NONFOLLOWER-LAG-USDC'].aggressivenessAutoFollow, false);

    assert.equal(byPair['STOPPED-AF-USDC'].aggressivenessLevel, 'moderate');
    assert.equal(byPair['STOPPED-AF-USDC'].aggressivenessAutoFollow, true);
    assert.equal(byPair['STOPPED-AF-USDC'].regimeRunning, false);
  });

  it('reports aggressivenessAutoFollowEligible only when Macro Regime and Long-Term Bias are enabled', async () => {
    const app = setupConfig({
      exchanges: {
        coinbase: {
          pairs: {
            // Eligible: auto-follow + macroEnabled=true + default longTermBiasEnabled (true)
            'ELIGIBLE-USDC': {
              productId: 'ELIGIBLE-USDC',
              dryRun: false,
              regime: {
                ...DEFAULT_AGGRESSIVENESS_PRESETS.moderate,
                aggressiveness: 'moderate',
                aggressivenessAutoFollow: true,
                macroEnabled: true,
              },
            },
            // Inactive: auto-follow enabled, but macroEnabled=false (controller refreshOnce returns early)
            'MACRO-OFF-USDC': {
              productId: 'MACRO-OFF-USDC',
              dryRun: false,
              regime: {
                ...DEFAULT_AGGRESSIVENESS_PRESETS.moderate,
                aggressiveness: 'moderate',
                aggressivenessAutoFollow: true,
                macroEnabled: false,
                longTermBiasEnabled: true,
              },
            },
            // Inactive: auto-follow + macroEnabled=true, but longTermBiasEnabled=false
            'BIAS-OFF-USDC': {
              productId: 'BIAS-OFF-USDC',
              dryRun: false,
              regime: {
                ...DEFAULT_AGGRESSIVENESS_PRESETS.moderate,
                aggressiveness: 'moderate',
                aggressivenessAutoFollow: true,
                macroEnabled: true,
                longTermBiasEnabled: false,
              },
            },
            // Manual: macro + bias enabled, but auto-follow is off
            'MANUAL-MACRO-USDC': {
              productId: 'MANUAL-MACRO-USDC',
              dryRun: false,
              regime: {
                ...DEFAULT_AGGRESSIVENESS_PRESETS.moderate,
                aggressiveness: 'moderate',
                aggressivenessAutoFollow: false,
                macroEnabled: true,
                longTermBiasEnabled: true,
              },
            },
          },
        },
      },
    });

    const res = await invoke(app, 'GET /api/exchanges');
    assert.equal(res.statusCode, 200);
    const byPair = Object.fromEntries(res.body.exchanges.map((fund) => [fund.pair, fund]));

    assert.equal(byPair['ELIGIBLE-USDC'].aggressivenessAutoFollow, true);
    assert.equal(byPair['ELIGIBLE-USDC'].aggressivenessAutoFollowEligible, true);

    assert.equal(byPair['MACRO-OFF-USDC'].aggressivenessAutoFollow, true);
    assert.equal(byPair['MACRO-OFF-USDC'].aggressivenessAutoFollowEligible, false);

    assert.equal(byPair['BIAS-OFF-USDC'].aggressivenessAutoFollow, true);
    assert.equal(byPair['BIAS-OFF-USDC'].aggressivenessAutoFollowEligible, false);

    assert.equal(byPair['MANUAL-MACRO-USDC'].aggressivenessAutoFollow, false);
    assert.equal(byPair['MANUAL-MACRO-USDC'].aggressivenessAutoFollowEligible, false);
  });
});
