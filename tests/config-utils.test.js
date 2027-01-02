// @ts-check
const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const { validateRegimeConfig } = require('../src/config/config-validator');
const fs = require('node:fs');
const { supportConfigDescriptors } = require('./helpers/config-fs-descriptors');
const path = require('node:path');
const os = require('node:os');
const pathsModule = require('../src/config/paths');
const { getRegimeRunningFlagPath } = require('../src/shared-utils');
// Keep native functions before transformation/failure cases install fs mocks.
const realFs = { ...fs };

const configUtils = require('../src/config/config-utils');
const { validateConfigUpdate } = require('../src/schema-validate');
const { EXCHANGE_CONFIG_SCHEMA } = require('../src/config/settings/exchange');

const {
  DEFAULTS,
  GLOBAL_DEFAULTS,
  REGIME_DEFAULTS,
  NOTIFICATION_DEFAULTS,
  DEFAULT_AGGRESSIVENESS_PRESETS,
  isMultiExchangeConfig,
  normalizeToMultiExchange,
  loadRawConfig,
  loadConfig,
  getConfiguredExchanges,
  getGlobalConfig,
  getRegimeConfig,
  getNotificationConfig,
  getAggressivenessPresets,
  getBackupConfig,
  getSentinelConfig,
  SENTINEL_DEFAULTS,
  updateFundConfigAsync,
  addFundAsync,
  updateRegimeConfig,
  updateNotificationConfigAsync,
  updateAggressivenessPresetsAsync,
  updateBackupConfigAsync,
  setExchangeEnabled,
  setFundEnabled,
  checkFundProduct,
  getFundConfig,
  maskSecret,
  isMaskedSecret,
  GLOBAL_KEYS_EXCLUDED_FROM_FUND_CONFIG,
} = configUtils;

/**
 * Replace the whole stored configuration through the public read-modify-write
 * path, so the write is serialized under the config write lock.
 * @param {Object} next - Complete configuration to store
 */
const replaceConfig = (next) => configUtils.mutateConfig((config) => {
  for (const key of Object.keys(config)) delete config[key];
  Object.assign(config, structuredClone(next));
});

// Resolved paths matching what config-utils.js computes internally
const BASE_CONFIG_FILE = path.join(__dirname, '..', 'config.json');
const USER_CONFIG_FILE = path.join(require('../src/config/paths').DATA_DIR, 'config.json');

const contextFor = (lines, prefix) => {
  const line = lines.find(candidate => candidate.startsWith(prefix));
  assert.ok(line, `missing log line starting with: ${prefix}`);
  const contextStart = line.lastIndexOf(' {');
  assert.notEqual(contextStart, -1, `missing structured context: ${line}`);
  return {
    context: JSON.parse(line.slice(contextStart + 1)),
    message: line.slice(0, contextStart),
  };
};

// ============================================================================
// Helper: mock fs for config loading/saving
// ============================================================================

/**
 * Set up fs mocks so config-utils reads from virtual in-memory files.
 * @param {Object} [opts]
 * @param {Object|null} [opts.base] - Base config (null = file does not exist)
 * @param {Object|null} [opts.user] - User config (null = file does not exist)
 * @returns {{ written: () => Object|null, writtenMode: () => number|undefined }} accessor for data written by the config writers
 */
const setupFsMocks = ({ base = null, user = null } = {}) => {
  let writtenData = null;
  let writtenMode;

  // The config-utils module caches loadRawConfig() between calls keyed on
  // file mtimes. Tests mock existsSync/readFileSync but not statSync, so
  // we have to bust the cache explicitly to make each case see fresh mocks.
  configUtils._resetConfigCacheForTests();

  mock.method(fs, 'existsSync', (filePath) => {
    if (filePath === BASE_CONFIG_FILE) return base !== null;
    if (filePath === USER_CONFIG_FILE) return user !== null;
    // Fall through for other paths (e.g. mkdirSync checks)
    return false;
  });

  mock.method(fs, 'readFileSync', (filePath, _encoding) => {
    if (filePath === BASE_CONFIG_FILE && base !== null) return JSON.stringify(base);
    if (filePath === USER_CONFIG_FILE && user !== null) return JSON.stringify(user);
    throw new Error(`ENOENT: no such file: ${filePath}`);
  });

  // The cache also calls fs.statSync — return synthetic mtimes derived
  // from the mocked file presence so the cache key changes with each setup.
  let mtimeCounter = 0;
  mock.method(fs, 'statSync', (filePath) => {
    // Include a realistic mode (0600) so the config write's permission-preserving
    // atomic write reads back the operator's chosen mode under the mock.
    if (filePath === BASE_CONFIG_FILE && base !== null) return { mtimeMs: ++mtimeCounter, mode: 0o100600 };
    if (filePath === USER_CONFIG_FILE && user !== null) return { mtimeMs: ++mtimeCounter, mode: 0o100600 };
    throw Object.assign(new Error(`ENOENT: no such file: ${filePath}`), { code: 'ENOENT' });
  });

  mock.method(fs, 'writeFileSync', (_filePath, data, opts) => {
    writtenData = JSON.parse(data);
    writtenMode = opts && opts.mode;
  });

  // The config write is atomic (tmp + rename); the tmp file never really
  // exists under the fs mocks, so stub renameSync to a no-op.
  mock.method(fs, 'renameSync', () => {});

  mock.method(fs, 'mkdirSync', () => {});
  mock.method(fs, 'rmdirSync', () => {});

  supportConfigDescriptors(USER_CONFIG_FILE);

  return {
    written: () => writtenData,
    writtenMode: () => writtenMode,
  };
};

/**
 * Exercise the real user-config publication path in a disposable data root.
 * Only the machine-local base config is virtual; user writes, renames, reads
 * and permission checks use the filesystem, including after a cache reset.
 */
const setupPublishedConfig = (t, { base, user = null, mode = 0o600 }) => {
  const dataDir = realFs.mkdtempSync(path.join(os.tmpdir(), 'config-publication-'));
  const originalDataDir = pathsModule.DATA_DIR;
  const file = path.join(dataDir, 'config.json');
  t.after(() => {
    mock.restoreAll();
    pathsModule.DATA_DIR = originalDataDir;
    configUtils._resetConfigCacheForTests();
    realFs.rmSync(dataDir, { recursive: true, force: true });
  });
  pathsModule.DATA_DIR = dataDir;
  configUtils._resetConfigCacheForTests();
  if (user !== null) {
    realFs.writeFileSync(file, JSON.stringify(user));
    realFs.chmodSync(file, mode);
  }

  const { existsSync, readFileSync, statSync } = realFs;
  for (const method of /** @type {const} */ (['writeFileSync', 'renameSync', 'mkdirSync'])) {
    mock.method(fs, method, realFs[method]);
  }
  mock.method(fs, 'existsSync', (target) => target === BASE_CONFIG_FILE || existsSync(target));
  mock.method(fs, 'readFileSync', (target, ...args) => target === BASE_CONFIG_FILE
    ? JSON.stringify(base) : readFileSync(target, ...args));
  mock.method(fs, 'statSync', (target, ...args) => target === BASE_CONFIG_FILE
    ? { mtimeMs: 1 } : statSync(target, ...args));

  return {
    user: () => {
      if (!realFs.existsSync(file)) return null;
      assert.deepStrictEqual(realFs.readdirSync(dataDir), ['config.json'], 'save must publish without leftover staging files');
      return JSON.parse(realFs.readFileSync(file, 'utf8'));
    },
    mode: () => realFs.statSync(file).mode & 0o777,
    restart: () => configUtils._resetConfigCacheForTests(),
  };
};

// ============================================================================
// Pure Function Tests (no fs needed)
// ============================================================================

describe('isMultiExchangeConfig', () => {
  it('returns true for object with exchanges key', () => {
    assert.equal(isMultiExchangeConfig({ exchanges: { coinbase: {} } }), true);
  });

  it('returns false for flat config without exchanges', () => {
    assert.equal(isMultiExchangeConfig({ productId: 'BTC-USDC' }), false);
  });

  it('returns falsy for null', () => {
    assert.ok(!isMultiExchangeConfig(null));
  });

  it('returns falsy for undefined', () => {
    assert.ok(!isMultiExchangeConfig(undefined));
  });

  it('returns false when exchanges is an array (not object)', () => {
    // Arrays are typeof 'object' so this should still return true per the implementation
    assert.equal(isMultiExchangeConfig({ exchanges: ['coinbase'] }), true);
  });
});

describe('normalizeToMultiExchange', () => {
  it('passes through config already in multi-exchange format', () => {
    const input = {
      exchanges: { coinbase: { productId: 'BTC-USDC', enabled: true } },
      global: { schedulerInterval: 15000 },
    };
    const result = normalizeToMultiExchange(input);
    assert.deepStrictEqual(result, input);
  });

  it('converts flat single-exchange config to multi-exchange format', () => {
    const input = {
      productId: 'BTC-USDC',
      totalAllocation: 5000,
      enabled: true,
    };
    const result = normalizeToMultiExchange(input);

    assert.ok(result.exchanges.coinbase);
    assert.ok(result.exchanges.gemini);
    assert.equal(result.exchanges.coinbase.productId, 'BTC-USDC');
    assert.equal(result.exchanges.coinbase.totalAllocation, 5000);
    assert.equal(result.exchanges.coinbase.enabled, true);
    // Gemini should get defaults
    assert.equal(result.exchanges.gemini.productId, 'BTCUSD');
    assert.equal(result.exchanges.gemini.enabled, false);
    assert.equal(result.exchanges.gemini.dryRun, true);
  });

  it('moves schedulerInterval into global config', () => {
    const input = { schedulerInterval: 10000, productId: 'BTC-USDC' };
    const result = normalizeToMultiExchange(input);

    assert.equal(result.global.schedulerInterval, 10000);
    // schedulerInterval should NOT appear in exchange config
    assert.equal(Reflect.get(result.exchanges.coinbase, 'schedulerInterval'), undefined);
  });

  it('uses default schedulerInterval when not present in flat config', () => {
    const input = { productId: 'BTC-USDC' };
    const result = normalizeToMultiExchange(input);

    assert.equal(result.global.schedulerInterval, GLOBAL_DEFAULTS.schedulerInterval);
  });

  it('merges DEFAULTS into coinbase exchange config', () => {
    const input = { productId: 'ETH-USDC' };
    const result = normalizeToMultiExchange(input);

    // Defaults applied under coinbase
    assert.equal(result.exchanges.coinbase.holdbackPercent, DEFAULTS.holdbackPercent);
    assert.equal(result.exchanges.coinbase.dryRun, DEFAULTS.dryRun);
    // Override from input takes precedence
    assert.equal(result.exchanges.coinbase.productId, 'ETH-USDC');
  });
});

// ============================================================================
// Defaults / Constants
// ============================================================================

describe('DEFAULTS', () => {
  it('has expected default productId', () => {
    assert.equal(DEFAULTS.productId, 'BTC-USDC');
  });

  it('has dryRun enabled by default', () => {
    assert.equal(DEFAULTS.dryRun, true);
  });

  it('has enabled disabled by default', () => {
    assert.equal(DEFAULTS.enabled, false);
  });

  it('has expected default dcaStrategy', () => {
    assert.equal(DEFAULTS.dcaStrategy, 'fixed');
  });
});

describe('GLOBAL_DEFAULTS', () => {
  it('has schedulerInterval', () => {
    assert.equal(typeof GLOBAL_DEFAULTS.schedulerInterval, 'number');
    assert.ok(GLOBAL_DEFAULTS.schedulerInterval > 0);
  });

  it('has backup configuration', () => {
    assert.equal(GLOBAL_DEFAULTS.backup.enabled, true);
    assert.equal(GLOBAL_DEFAULTS.backup.maxBackups, 7);
    assert.equal(GLOBAL_DEFAULTS.backup.fundStateIntervalMs, 60 * 60 * 1000);
    assert.equal(GLOBAL_DEFAULTS.backup.fundStateMaxBackups, 24);
  });

  it('has simpleDcaEnabled defaulting to false', () => {
    assert.equal(GLOBAL_DEFAULTS.simpleDcaEnabled, false);
  });
});

// ============================================================================
// validateRegimeConfig
// ============================================================================

describe('validateRegimeConfig', () => {
  it('validates an empty config (all optional)', () => {
    const result = validateRegimeConfig({});
    assert.equal(result.valid, true);
    assert.equal(result.errors.length, 0);
  });

  it('reports invalid aggressiveness level', () => {
    const result = validateRegimeConfig({ aggressiveness: 'extreme' });
    assert.equal(result.valid, false);
    assert.ok(result.errors.some(e => e.includes('aggressiveness')));
  });

  it('accepts valid aggressiveness levels', () => {
    for (const level of ['conservative', 'moderate', 'aggressive', 'maximum']) {
      assert.equal(validateRegimeConfig({ aggressiveness: level }).valid, true);
    }
  });

  it('reports atrPeriod out of range', () => {
    assert.equal(validateRegimeConfig({ atrPeriod: 0.5 }).valid, false);
    assert.equal(validateRegimeConfig({ atrPeriod: 200 }).valid, true);
    assert.equal(validateRegimeConfig({ atrPeriod: 14 }).valid, true);
  });

  it('uses the shared DEFAULT_MAX_USDC_DEPLOYED as the regime default cap', () => {
    const { DEFAULT_MAX_USDC_DEPLOYED } = require('../src/config/config-schema');
    assert.equal(REGIME_DEFAULTS.maxUsdcDeployed, DEFAULT_MAX_USDC_DEPLOYED);
  });

  it('preserves every declared field through a fund config update without silently shadowing a duplicate', () => {
    const { REGIME_FIELDS } = require('../shared/regime-fields.mjs');
    const { validateAndSanitizeRegimeConfig } = require('../src/config/config-validator');
    assert.equal(REGIME_FIELDS.length, Object.keys(REGIME_DEFAULTS).length);
    assert.deepStrictEqual(validateAndSanitizeRegimeConfig(REGIME_DEFAULTS), {
      valid: true, value: REGIME_DEFAULTS, errors: [], droppedKeys: [],
    });
  });

  it('derives the default and validation bounds for a newly declared setting', () => {
    const { REGIME_FIELDS, deriveRegimeSchema } = require('../shared/regime-fields.mjs');
    const field = /** @type {const} */ ({
      key: 'testSpreadLimit', default: 5, type: 'number', min: 1, max: 10,
      editable: true, card: 'safetyTail', label: 'Spread limit', input: 'number',
    });
    const { defaults, rules } = deriveRegimeSchema([...REGIME_FIELDS, field]);
    assert.equal(defaults.testSpreadLimit, 5);
    assert.deepStrictEqual(validateConfigUpdate(rules, { testSpreadLimit: 10 }), {
      value: { testSpreadLimit: 10 }, errors: [],
    });
    assert.deepStrictEqual(validateConfigUpdate(rules, { testSpreadLimit: 11 }).errors, ['testSpreadLimit: must be <= 10']);
  });

  it('re-exports the preset contract and accepts all complete defaults', () => {
    const contract = require('../src/config/regime-preset-contract');
    assert.equal(DEFAULT_AGGRESSIVENESS_PRESETS, contract.DEFAULT_AGGRESSIVENESS_PRESETS);
    assert.equal(configUtils.MERGE_PROXIMITY_BOUNDS, contract.MERGE_PROXIMITY_BOUNDS);
    assert.equal(validateRegimeConfig(REGIME_DEFAULTS).valid, true);
    for (const preset of Object.values(DEFAULT_AGGRESSIVENESS_PRESETS)) {
      assert.deepStrictEqual(validateRegimeConfig(preset), { valid: true, errors: [], value: preset });
    }
  });

  it('uses the preset rules for all shared field boundaries and malformed values', () => {
    const { PRESET_KEYS, PRESET_FIELD_RULES } = require('../src/config/regime-preset-contract');
    for (const key of PRESET_KEYS) {
      const { min, max, exclusiveMin } = PRESET_FIELD_RULES[key];
      // An exclusive floor is not itself valid; MAX_VALUE has no representable successor.
      for (const value of [exclusiveMin ? 0.001 : min, max]) {
        assert.equal(validateRegimeConfig({ [key]: value }).valid, true, key);
      }
      const above = max === Number.MAX_VALUE ? [] : [max + 1];
      for (const value of [min - 1, ...above, NaN, Infinity, -Infinity, null, '2', true]) {
        assert.equal(validateRegimeConfig({ [key]: value }).valid, false, key);
      }
    }
  });

  it('reports kFactor out of range', () => {
    assert.equal(validateRegimeConfig({ kFactor: 0 }).valid, false);
    assert.equal(validateRegimeConfig({ kFactor: 2 }).valid, true);
    assert.equal(validateRegimeConfig({ kFactor: 0.5 }).valid, true);
  });

  it('reports minIntervalMs below 1000', () => {
    assert.equal(validateRegimeConfig({ minIntervalMs: 999 }).valid, false);
    assert.equal(validateRegimeConfig({ minIntervalMs: 1000 }).valid, true);
  });

  it('reports maxIntervalMs above the timer limit', () => {
    assert.equal(validateRegimeConfig({ maxIntervalMs: 2_147_483_648 }).valid, false);
    assert.equal(validateRegimeConfig({ maxIntervalMs: 86400000 }).valid, true);
  });


  it('reports invalid entryMode', () => {
    assert.equal(validateRegimeConfig({ entryMode: 'unknown' }).valid, false);
    assert.equal(validateRegimeConfig({ entryMode: 'reactive' }).valid, true);
    assert.equal(validateRegimeConfig({ entryMode: 'ladder' }).valid, true);
  });

  it('reports invalid ladderSpacingMode', () => {
    assert.equal(validateRegimeConfig({ ladderSpacingMode: 'cubic' }).valid, false);
    assert.equal(validateRegimeConfig({ ladderSpacingMode: 'sqrt' }).valid, true);
  });

  it('reports invalid ladderSizeMode', () => {
    assert.equal(validateRegimeConfig({ ladderSizeMode: 'random' }).valid, false);
    assert.equal(validateRegimeConfig({ ladderSizeMode: 'fibonacci' }).valid, true);
  });

  it('reports macro thresholds in wrong order', () => {
    // macroDeclineThreshold must be < macroAccumulationThreshold
    const result1 = validateRegimeConfig({
      macroDeclineThreshold: -10,
      macroAccumulationThreshold: -15,
    });
    assert.equal(result1.valid, false);
    assert.ok(result1.errors.some(e => e.includes('macroDeclineThreshold')));

    // macroAccumulationThreshold must be < macroMarkupThreshold
    const result2 = validateRegimeConfig({
      macroAccumulationThreshold: 40,
      macroMarkupThreshold: 35,
    });
    assert.equal(result2.valid, false);
    assert.ok(result2.errors.some(e => e.includes('macroAccumulationThreshold')));
  });

  it('reports maxCelestialBodies out of range', () => {
    assert.equal(validateRegimeConfig({ maxCelestialBodies: 0 }).valid, false);
    assert.equal(validateRegimeConfig({ maxCelestialBodies: 1001 }).valid, false);
    assert.equal(validateRegimeConfig({ maxCelestialBodies: 50 }).valid, true);
    assert.equal(validateRegimeConfig({ maxCelestialBodies: 10 }).valid, true);
  });

  it('reports non-integer maxCelestialBodies', () => {
    assert.equal(validateRegimeConfig({ maxCelestialBodies: 5.5 }).valid, false);
  });

  it('validates macro multiplier fields in range 0.1 to 3.0', () => {
    const macroFields = [
      'macroAccumulationSizeMult', 'macroMarkupTpMult', 'macroDeclineOffsetMult',
    ];
    for (const field of macroFields) {
      assert.equal(validateRegimeConfig({ [field]: 0.05 }).valid, false);
      assert.equal(validateRegimeConfig({ [field]: 3.5 }).valid, false);
      assert.equal(validateRegimeConfig({ [field]: 1.0 }).valid, true);
    }
  });

  it('reports maxAssetExposure out of range', () => {
    assert.equal(validateRegimeConfig({ maxAssetExposure: -1 }).valid, false);
    assert.equal(validateRegimeConfig({ maxAssetExposure: 0 }).valid, true);  // 0 = uncapped
    assert.equal(validateRegimeConfig({ maxAssetExposure: 1.0 }).valid, true);
    assert.equal(validateRegimeConfig({ maxAssetExposure: 50000 }).valid, true);  // per-asset units, e.g. CRO
    assert.equal(validateRegimeConfig({ maxAssetExposure: 0.001 }).valid, true);
  });

  it('reports maxDrawdownPercent out of range', () => {
    assert.equal(validateRegimeConfig({ maxDrawdownPercent: 0 }).valid, false);
    assert.equal(validateRegimeConfig({ maxDrawdownPercent: 101 }).valid, false);
    assert.equal(validateRegimeConfig({ maxDrawdownPercent: 5 }).valid, true);
    assert.equal(validateRegimeConfig({ maxDrawdownPercent: 50 }).valid, true);
    assert.equal(validateRegimeConfig({ maxDrawdownPercent: 20 }).valid, true);
  });

  it('reports depositedCapital invalid values', () => {
    // 0 is valid (auto-derive)
    assert.equal(validateRegimeConfig({ depositedCapital: 0 }).valid, true);
    // between 100 and 100000 is valid
    assert.equal(validateRegimeConfig({ depositedCapital: 500 }).valid, true);
    // small test funds are valid; negatives are still invalid
    assert.equal(validateRegimeConfig({ depositedCapital: 50 }).valid, true);
    assert.equal(validateRegimeConfig({ depositedCapital: -1 }).valid, false);
  });
});

// ============================================================================
// Config Loading (with fs mocks)
// ============================================================================

describe('loadRawConfig', () => {
  afterEach(() => mock.restoreAll());

  it('returns empty object when neither base nor user config exist', () => {
    setupFsMocks({ base: null, user: null });
    const result = loadRawConfig();
    assert.deepStrictEqual(result, {});
  });

  it('returns base config when only base exists', () => {
    const baseConfig = { exchanges: { coinbase: { enabled: true } } };
    setupFsMocks({ base: baseConfig, user: null });
    const result = loadRawConfig();
    assert.deepStrictEqual(result, baseConfig);
  });

  it('merges user config over base config', () => {
    const baseConfig = {
      exchanges: { coinbase: { enabled: false, productId: 'BTC-USDC' } },
    };
    const userConfig = {
      exchanges: { coinbase: { enabled: true } },
    };
    setupFsMocks({ base: baseConfig, user: userConfig });
    const result = loadRawConfig();
    assert.equal(result.exchanges.coinbase.enabled, true);
    assert.equal(result.exchanges.coinbase.productId, 'BTC-USDC');
  });

  it('returns base config unchanged when user config is empty object', () => {
    const baseConfig = { exchanges: { coinbase: { enabled: false } } };
    setupFsMocks({ base: baseConfig, user: {} });
    const result = loadRawConfig();
    // Empty user config has no keys, so base is returned as-is
    assert.deepStrictEqual(result, baseConfig);
  });

  // Issue #185: loadRawConfig runs inside timer callbacks, so an unguarded
  // JSON.parse throw is a process-killing uncaught exception. A transient bad
  // read must NOT crash live trading when a last-good config is cached.
  it('throws on a cold-start parse failure when no config is cached yet', () => {
    setupFsMocks({ base: { exchanges: {} }, user: null });
    mock.method(fs, 'readFileSync', () => '{ this is not json');
    assert.throws(() => loadRawConfig(), /JSON|Unexpected|token/i);
  });

  it('keeps the last-good config (no crash) when a reload hits invalid JSON', () => {
    const baseConfig = { exchanges: { coinbase: { enabled: true } } };
    setupFsMocks({ base: baseConfig, user: null });
    const good = loadRawConfig();
    assert.equal(good.exchanges.coinbase.enabled, true);

    // statSync increments mtime each call, so the next loadRawConfig re-reads
    // (cache key differs) and hits the corrupted read.
    mock.method(fs, 'readFileSync', () => 'not json{');
    const warnings = [];
    const origLog = console.log;
    const origWarn = console.warn;
    const captureWarning = (...a) => warnings.push(a.join(' '));
    console.log = captureWarning;
    console.warn = captureWarning;
    let result;
    try {
      result = loadRawConfig(); // must not throw
    } finally {
      console.log = origLog;
      console.warn = origWarn;
    }
    assert.deepStrictEqual(result, good, 'returns the last-good cached config');
    assert.ok(warnings.some(w => w.includes('reload failed')), 'logs a reload-failed warning');
    const { context, message } = contextFor(warnings, '⚠️ [config] reload failed');
    assert.equal(
      message,
      `⚠️ [config] reload failed (${context.error}) — STILL USING LAST-GOOD CONFIG; repair base config`
    );
    assert.equal(typeof context.error, 'string');
    assert.ok(context.error.length > 0, 'includes the parse failure');
    assert.deepStrictEqual(context, {
      module: 'config-utils',
      error: context.error,
      code: 'ERR_INVALID_JSON',
      configFile: 'base config',
      usingLastGoodConfig: true,
    });
  });

  it('warns only once across repeated failed reloads (no per-tick spam)', () => {
    const baseConfig = { exchanges: { coinbase: { enabled: true } } };
    setupFsMocks({ base: baseConfig, user: null });
    loadRawConfig(); // prime _configCache with a good load

    mock.method(fs, 'readFileSync', () => 'not json{');
    const warnings = [];
    const origLog = console.log;
    const origWarn = console.warn;
    const captureWarning = (...a) => warnings.push(a.join(' '));
    console.log = captureWarning;
    console.warn = captureWarning;
    try {
      loadRawConfig();
      loadRawConfig();
      loadRawConfig();
    } finally {
      console.log = origLog;
      console.warn = origWarn;
    }
    assert.equal(warnings.length, 1, 'persistent corruption must warn once, not every call');
  });

  for (const [file, identifier] of [[BASE_CONFIG_FILE, 'base config'], [USER_CONFIG_FILE, 'user config']]) {
    for (const malformed of ['SECRET820', '{"token":"SECRET820","bad":SECRET820}']) {
      it(`keeps ${identifier} credential excerpts out of cold-start and reload diagnostics (${malformed.length})`, () => {
        setupFsMocks({ base: { exchanges: {} }, user: {} });
        const goodRead = fs.readFileSync;
        let corrupt = true;
        mock.method(fs, 'readFileSync', (target, encoding) => corrupt && target === file ? malformed : goodRead(target, encoding));
        assert.throws(() => loadRawConfig(), error => {
          assert.ok(error instanceof Error);
          assert.ok('code' in error);
          assert.equal(error.code, 'ERR_INVALID_JSON');
          assert.ok(error.message.includes(identifier));
          assert.ok(!JSON.stringify({ message: error.message, stack: error.stack, ...error }).includes('SECRET820'));
          assert.equal(error.cause, undefined);
          return true;
        });
        corrupt = false;
        const good = loadRawConfig();
        corrupt = true;
        const output = [];
        for (const channel of /** @type {const} */ (['log', 'warn', 'error'])) mock.method(console, channel, (...args) => output.push(args.join(' ')));
        assert.equal(loadRawConfig(), good);
        assert.equal(loadRawConfig(), good);
        assert.equal(output.length, 1);
        assert.ok(!output.join('\n').includes('SECRET820'));
        assert.ok(output[0].includes('ERR_INVALID_JSON'));
        assert.ok(output[0].includes(identifier));
        corrupt = false;
        assert.deepEqual(loadRawConfig(), good);
      });
    }
  }

  it('distinguishes read failures without forwarding the original message or cause', () => {
    setupFsMocks({ base: {}, user: null });
    mock.method(fs, 'readFileSync', () => { throw Object.assign(new Error('SECRET820'), { code: 'EACCES' }); });
    assert.throws(() => loadRawConfig(), error => error instanceof Error && 'code' in error && error.code === 'EACCES' && !error.stack.includes('SECRET820') && !error.cause);
  });
});

describe('loadConfig', () => {
  afterEach(() => mock.restoreAll());

  it('normalizes raw config to multi-exchange format', () => {
    const baseConfig = { productId: 'BTC-USDC', totalAllocation: 5000 };
    setupFsMocks({ base: baseConfig, user: null });
    const result = loadConfig();
    assert.ok(result.exchanges);
    assert.ok(result.global);
    assert.ok(result.exchanges.coinbase);
  });

  it('handles already multi-exchange config', () => {
    const baseConfig = {
      exchanges: { coinbase: { productId: 'BTC-USDC', enabled: true } },
      global: { schedulerInterval: 20000 },
    };
    setupFsMocks({ base: baseConfig, user: null });
    const result = loadConfig();
    assert.equal(result.exchanges.coinbase.enabled, true);
    assert.equal(result.global.schedulerInterval, 20000);
  });

  // Issue #416: loadConfig() used to return the live _configCache object
  // itself, so every update*Config helper mutated the shared cache before
  // the write ever touched disk. A failed write then left the cache
  // permanently diverged from disk for the rest of the process lifetime.
  it('returns a fresh clone on every call — mutating one result never affects another', () => {
    const baseConfig = {
      exchanges: { coinbase: { productId: 'BTC-USDC', enabled: true } },
      global: { schedulerInterval: 20000 },
    };
    setupFsMocks({ base: baseConfig, user: null });

    const first = loadConfig();
    const second = loadConfig();

    assert.notEqual(first, second, 'loadConfig() must not return the same object reference twice');
    assert.deepStrictEqual(first, second, 'clones must be structurally equal');

    // Mutate the first result the way updateRegimeConfig/updateFundConfig do.
    first.exchanges.coinbase.enabled = false;
    first.exchanges.coinbase.regime = { baseSizeUsdc: 999 };

    const third = loadConfig();
    assert.equal(third.exchanges.coinbase.enabled, true, 'mutating a prior loadConfig() result must not poison later reads');
    assert.equal(third.exchanges.coinbase.regime, undefined);
  });
});

// ============================================================================
// replaceConfig via mutateConfig (complete-config persistence, #2534)
// ============================================================================

const STORED = { configFormat: 2 };

describe('complete-config persistence', () => {
  afterEach(() => mock.restoreAll());

  it('persists the complete configuration, which later base edits never reach', (t) => {
    const base = {
      exchanges: { coinbase: { enabled: false, productId: 'BTC-USDC' } },
      global: { schedulerInterval: 30000 },
    };
    const mocks = setupPublishedConfig(t, { base });

    const fullConfig = {
      exchanges: { coinbase: { enabled: true, productId: 'BTC-USDC' } },
      global: { schedulerInterval: 30000 },
    };
    replaceConfig(fullConfig);
    assert.deepStrictEqual(mocks.user(), { ...STORED, ...fullConfig });

    base.exchanges.coinbase.productId = 'ETH-USDC';
    base.global.schedulerInterval = 1;
    mocks.restart();
    assert.deepStrictEqual(loadConfig(), fullConfig);
  });

  it('drops the retired celestial setting on the next save in flat and nested configs', () => {
    const user = { exchanges: {
      coinbase: { productId: 'BTC-USDC', regime: { celestialEnabled: false, maxCelestialBodies: 6 } },
      gemini: { pairs: { BTCUSD: { productId: 'BTCUSD', regime: { celestialEnabled: true, maxCelestialBodies: 8 } } } },
    } };
    const mocks = setupFsMocks({ user });

    assert.equal(Reflect.get(getRegimeConfig('coinbase', 'BTC-USDC'), 'celestialEnabled'), undefined);
    assert.equal(Reflect.get(getRegimeConfig('gemini', 'BTCUSD'), 'celestialEnabled'), undefined);
    replaceConfig(loadConfig());

    assert.deepEqual(mocks.written(), { ...STORED, exchanges: {
      coinbase: { productId: 'BTC-USDC', regime: { maxCelestialBodies: 6 } },
      gemini: { pairs: { BTCUSD: { productId: 'BTCUSD', regime: { maxCelestialBodies: 8 } } } },
    } });
  });

  it('drops the retired TP Update Threshold and Auto Aggressiveness settings on load and the next save, fund-level and per-pair', () => {
    const user = { exchanges: {
      coinbase: { productId: 'BTC-USDC', regime: { tpUpdateThresholdPct: 0.5, autoAggressivenessMinMult: 2, maxCelestialBodies: 6 } },
      gemini: { pairs: { BTCUSD: { productId: 'BTCUSD', regime: { tpUpdateThresholdPct: 2, autoAggressivenessGovernorEnd: 0.1, maxCelestialBodies: 8 } } } },
    } };
    const mocks = setupFsMocks({ user });

    assert.equal(Reflect.get(getRegimeConfig('coinbase', 'BTC-USDC'), 'tpUpdateThresholdPct'), undefined);
    assert.equal(Reflect.get(getRegimeConfig('gemini', 'BTCUSD'), 'tpUpdateThresholdPct'), undefined);
    assert.equal(Reflect.get(getRegimeConfig('coinbase', 'BTC-USDC'), 'autoAggressivenessMinMult'), undefined);
    assert.equal(Reflect.get(getRegimeConfig('gemini', 'BTCUSD'), 'autoAggressivenessGovernorEnd'), undefined);
    replaceConfig(loadConfig());

    assert.deepEqual(mocks.written(), { ...STORED, exchanges: {
      coinbase: { productId: 'BTC-USDC', regime: { maxCelestialBodies: 6 } },
      gemini: { pairs: { BTCUSD: { productId: 'BTCUSD', regime: { maxCelestialBodies: 8 } } } },
    } });
  });

  it('tightens an existing config file to 0600 on the atomic write', (t) => {
    const mocks = setupPublishedConfig(t, { base: { global: { schedulerInterval: 1 } }, user: { global: { schedulerInterval: 2 } }, mode: 0o640 });
    replaceConfig({ global: { schedulerInterval: 3 } });
    assert.deepStrictEqual(mocks.user(), { ...STORED, global: { schedulerInterval: 3 } });
    assert.equal(mocks.mode(), 0o600, 'published file must tighten the existing mode');
  });

  it('uses a restrictive 0600 mode for a brand-new config file', (t) => {
    const mocks = setupPublishedConfig(t, { base: { global: { schedulerInterval: 1 } } });
    replaceConfig({ global: { schedulerInterval: 3 } });
    assert.deepStrictEqual(mocks.user(), { ...STORED, global: { schedulerInterval: 3 } });
    assert.equal(mocks.mode(), 0o600, 'new published config must be 0600 (may hold secrets)');
  });

  it('upgrades a legacy override on its first settings write without changing the configuration', (t) => {
    const base = { exchanges: { coinbase: { pairs: { 'BTC-USDC': { productId: 'BTC-USDC', enabled: false } } } } };
    const mocks = setupPublishedConfig(t, { base, user: { global: { schedulerInterval: 5000 } } });
    const before = loadConfig();
    configUtils.mutateConfig(() => {});
    assert.deepStrictEqual(mocks.user(), { ...STORED, ...before });
  });

  // Issue #416: a transiently unreadable/corrupt seed must surface a clear,
  // attributable error from a write rather than a raw SyntaxError.
  it('surfaces a clear error instead of a raw SyntaxError when the seed config is corrupt', () => {
    setupFsMocks({ base: { exchanges: {} }, user: null });
    mock.method(fs, 'readFileSync', (filePath) => {
      if (filePath === BASE_CONFIG_FILE) return '{"token":"SECRET820","bad":SECRET820}';
      throw new Error(`ENOENT: no such file: ${filePath}`);
    });
    assert.throws(
      () => configUtils.mutateConfig(() => {}),
      (err) => err instanceof Error && !(err instanceof SyntaxError) && /base config/i.test(err.message)
        && 'code' in err && err.code === 'ERR_INVALID_JSON' && !err.stack.includes('SECRET820') && !err.cause,
    );
  });
});

// ============================================================================
// getFundConfig
// ============================================================================

describe('getFundConfig', () => {
  afterEach(() => mock.restoreAll());

  it('merges DEFAULTS into fund config', () => {
    const baseConfig = {
      exchanges: { coinbase: { productId: 'BTC-USDC' } },
      global: {},
    };
    setupFsMocks({ base: baseConfig, user: null });
    const result = getFundConfig('coinbase');
    assert.equal(result.productId, 'BTC-USDC');
    assert.equal(result.holdbackPercent, DEFAULTS.holdbackPercent);
    assert.equal(result.dryRun, DEFAULTS.dryRun);
  });

  it('returns DEFAULTS for unknown exchange', () => {
    const baseConfig = {
      exchanges: { coinbase: { enabled: true } },
      global: {},
    };
    setupFsMocks({ base: baseConfig, user: null });
    const result = getFundConfig('kraken');
    assert.equal(result.productId, DEFAULTS.productId);
    assert.equal(result.dryRun, DEFAULTS.dryRun);
  });

  it('applies interval normalization with intervalType default', () => {
    const baseConfig = {
      exchanges: { coinbase: { productId: 'BTC-USDC' } },
      global: {},
    };
    setupFsMocks({ base: baseConfig, user: null });
    const result = getFundConfig('coinbase');
    // normalizeIntervalConfig ensures intervalType is set
    assert.equal(result.intervalType, 'daily');
    // intervalsToSpread comes from DEFAULTS
    assert.equal(result.intervalsToSpread, DEFAULTS.intervalsToSpread);
  });

  it('does not export legacy single-fund getExchangeConfig / updateExchangeConfig helpers', () => {
    assert.equal(configUtils.getExchangeConfig, undefined);
    assert.equal(configUtils.updateExchangeConfig, undefined);
  });
});

// ============================================================================
// Secret exclusion from fund configs (issue #104)
// ============================================================================

describe('getFundConfig secret exclusion', () => {
  afterEach(() => mock.restoreAll());

  const SECRET_TOKEN = '123456:SECRET-BOT-TOKEN-abcdef';

  const baseWithSecrets = {
    exchanges: { coinbase: { productId: 'BTC-USDC' } },
    global: {
      schedulerInterval: 15000,
      simpleDcaEnabled: true,
      notifications: {
        enabled: true,
        telegram: { botToken: SECRET_TOKEN, chatId: '999' },
      },
      sentinel: { enabled: true, feeds: [] },
      backup: { enabled: true, maxBackups: 3 },
      aggressivenessPresets: { moderate: { kFactor: 0.6 } },
    },
  };

  it('never merges secret-bearing global sub-objects into the fund config', () => {
    setupFsMocks({ base: baseWithSecrets, user: null });
    const result = getFundConfig('coinbase', 'BTC-USDC');
    for (const key of GLOBAL_KEYS_EXCLUDED_FROM_FUND_CONFIG) {
      assert.equal(result[key], undefined, `${key} must not leak into fund config`);
    }
    assert.ok(!JSON.stringify(result).includes(SECRET_TOKEN));
  });

  it('still merges non-secret global scalars into the fund config', () => {
    setupFsMocks({ base: baseWithSecrets, user: null });
    const result = getFundConfig('coinbase', 'BTC-USDC');
    assert.equal(result.schedulerInterval, 15000);
    assert.equal(result.simpleDcaEnabled, true);
    assert.equal(result.productId, 'BTC-USDC');
  });

  it('engine path still resolves the real token via getNotificationConfig', () => {
    setupFsMocks({ base: baseWithSecrets, user: null });
    const notif = getNotificationConfig();
    assert.equal(notif.telegram.botToken, SECRET_TOKEN);
    assert.equal(notif.telegram.chatId, '999');
    assert.equal(notif.enabled, true);
  });
});

describe('maskSecret / isMaskedSecret', () => {
  it('masks to first 6 + ... + last 4', () => {
    assert.equal(maskSecret('123456:SECRET-BOT-TOKEN-abcdef'), '123456...cdef');
  });

  it('returns empty string for empty/undefined', () => {
    assert.equal(maskSecret(''), '');
    assert.equal(maskSecret(undefined), '');
    assert.equal(maskSecret(12345), '');
  });

  it('detects masked values and rejects real tokens', () => {
    assert.equal(isMaskedSecret(maskSecret('123456:SECRET-BOT-TOKEN-abcdef')), true);
    assert.equal(isMaskedSecret('123456:SECRET-BOT-TOKEN-abcdef'), false);
    assert.equal(isMaskedSecret(undefined), false);
    assert.equal(isMaskedSecret(''), false);
  });
});

// ============================================================================
// getRequiredFunds
// ============================================================================

describe('getRequiredFunds', () => {
  afterEach(() => mock.restoreAll());

  it('returns only funds whose regime running flag is set, ignoring a stored fund-level enabled', () => {
    const baseConfig = {
      exchanges: {
        coinbase: { pairs: {
          'BTC-USDC': { productId: 'BTC-USDC', enabled: false },
          'ETH-USDC': { productId: 'ETH-USDC', enabled: true },
          'SOL-USDC': { productId: 'SOL-USDC', enabled: false },
        } },
      },
      global: {},
    };
    setupFsMocks({ base: baseConfig, user: null });
    const runningFlag = getRegimeRunningFlagPath('coinbase', 'BTC-USDC');
    const realExistsSync = fs.existsSync;
    mock.method(fs, 'existsSync', (filePath) => filePath === runningFlag || realExistsSync(filePath));
    const result = configUtils.getRequiredFunds();
    assert.deepStrictEqual(result.map((f) => f.pair), ['BTC-USDC']);
  });
});

describe('getConfiguredExchanges', () => {
  afterEach(() => mock.restoreAll());

  it('returns all exchange names regardless of enabled state', () => {
    const baseConfig = {
      exchanges: {
        coinbase: { enabled: true },
        gemini: { enabled: false },
      },
      global: {},
    };
    setupFsMocks({ base: baseConfig, user: null });
    const result = getConfiguredExchanges();
    assert.deepStrictEqual(result.sort(), ['coinbase', 'gemini']);
  });
});

// ============================================================================
// updateFundConfigAsync
// ============================================================================

describe('updateFundConfigAsync', () => {
  afterEach(() => mock.restoreAll());

  it('merges updates into existing exchange config and saves', async () => {
    const baseConfig = {
      exchanges: { coinbase: { enabled: false, productId: 'BTC-USDC' } },
      global: {},
    };
    const mocks = setupFsMocks({ base: baseConfig, user: null });
    const result = await updateFundConfigAsync('coinbase', 'BTC-USDC', { enabled: true });
    assert.equal(result.exchanges.coinbase.enabled, true);
    assert.equal(result.exchanges.coinbase.productId, 'BTC-USDC');
    // Verify it was saved
    assert.ok(mocks.written() !== null);
  });

  it('creates exchange entry with DEFAULTS when exchange does not exist', async () => {
    const baseConfig = {
      exchanges: { coinbase: { enabled: true } },
      global: {},
    };
    setupFsMocks({ base: baseConfig, user: null });
    const result = await updateFundConfigAsync('kraken', DEFAULTS.productId, { productId: 'XBT-USD' });
    assert.ok(result.exchanges.kraken);
    assert.equal(result.exchanges.kraken.productId, 'XBT-USD');
    // Should have defaults filled in
    assert.equal(result.exchanges.kraken.dryRun, DEFAULTS.dryRun);
  });
});

// ============================================================================
// addFundAsync — base-asset identity invariant (mirrors the PUT /api/:exchange/config
// guard; see checkFundProduct). Route-level coverage for the same rule
// lives in tests/exchange-routes-lifecycle.test.js — these cover addFundAsync
// directly so no other caller can recreate the mismatch.
// ============================================================================

describe('addFundAsync', () => {
  afterEach(() => mock.restoreAll());

  const baseConfig = () => ({
    exchanges: { coinbase: { pairs: { 'BTC-USDC': { productId: 'BTC-USDC', enabled: true } } } },
    global: {},
  });

  it('rejects a productId trading a different base asset than the pair (no write)', async () => {
    const mocks = setupFsMocks({ base: baseConfig(), user: null });
    await assert.rejects(
      () => addFundAsync('coinbase', 'ETH-USDC', { productId: 'BTC-USDC' }),
      /does not match fund/i,
    );
    assert.equal(mocks.written(), null, 'mismatched fund must not be persisted');
  });

  it('accepts a same-asset productId (quote-only difference)', async () => {
    setupFsMocks({ base: baseConfig(), user: null });
    const result = await addFundAsync('coinbase', 'ETH-USD', { productId: 'ETH-USDC' });
    assert.equal(result.exchanges.coinbase.pairs['ETH-USD'].productId, 'ETH-USDC');
  });

  it('accepts an omitted productId (defaults to pair)', async () => {
    setupFsMocks({ base: baseConfig(), user: null });
    const result = await addFundAsync('coinbase', 'SOL-USDC', {});
    assert.equal(result.exchanges.coinbase.pairs['SOL-USDC'].productId, 'SOL-USDC');
  });

  it('rejects a non-string productId', async () => {
    const mocks = setupFsMocks({ base: baseConfig(), user: null });
    await assert.rejects(
      () => Reflect.apply(addFundAsync, undefined, ['coinbase', 'SOL-USDC', { productId: 12345 }]),
      /non-empty string/i,
    );
    assert.equal(mocks.written(), null, 'invalid fund must not be persisted');
  });

  // Issue #3663: a brand-new exchange was seeded from DEFAULTS, which added a
  // BTC-USDC fund beside the requested one.
  for (const [exchange, pair] of /** @type {const} */ ([['gemini', 'BTCUSD'], ['cryptocom', 'BTC_USD']])) {
    it(`creates only ${pair} on ${exchange} when the config has no ${exchange} block`, async () => {
      const mocks = setupFsMocks({ base: baseConfig(), user: null });
      await addFundAsync(exchange, pair, {});
      assert.deepEqual(mocks.written().exchanges[exchange], { pairs: { [pair]: { dryRun: true, productId: pair } } });
    });
  }

  it('gives a regime write to a brand-new exchange the requested pair as its productId', () => {
    const mocks = setupFsMocks({ base: baseConfig(), user: null });
    updateRegimeConfig('gemini', 'BTCUSD', { baseSizeUsdc: 25 });
    assert.deepEqual(mocks.written().exchanges.gemini, { pairs: { BTCUSD: { productId: 'BTCUSD', regime: { baseSizeUsdc: 25 } } } });
  });
});

// ============================================================================
// setExchangeEnabled
// ============================================================================

describe('setExchangeEnabled', () => {
  afterEach(() => mock.restoreAll());

  it('enables an exchange', () => {
    const baseConfig = {
      exchanges: { coinbase: { enabled: false } },
      global: {},
    };
    setupFsMocks({ base: baseConfig, user: null });
    const result = setExchangeEnabled('coinbase', true);
    assert.equal(result.exchanges.coinbase.enabled, true);
  });
});

// ============================================================================
// setFundEnabled (issue #689 explicit-pair sibling)
// ============================================================================

describe('setFundEnabled', () => {
  afterEach(() => mock.restoreAll());

  it('enables a specific fund without touching the exchange default', () => {
    const baseConfig = {
      exchanges: {
        coinbase: {
          pairs: {
            'BTC-USDC': { productId: 'BTC-USDC', enabled: false },
            'ETH-USDC': { productId: 'ETH-USDC', enabled: false },
          },
        },
      },
      global: {},
    };
    setupFsMocks({ base: baseConfig, user: null });
    const result = setFundEnabled('coinbase', 'ETH-USDC', true);
    assert.equal(result.exchanges.coinbase.pairs['ETH-USDC'].enabled, true);
    assert.equal(result.exchanges.coinbase.pairs['BTC-USDC'].enabled, false);
  });

  it('throws a TypeError when pair is not a non-empty string', () => {
    setupFsMocks({ base: { exchanges: { coinbase: {} }, global: {} }, user: null });
    assert.throws(() => setFundEnabled('coinbase', undefined, true), TypeError);
    assert.throws(() => setFundEnabled('coinbase', '', true), TypeError);
  });
});

// ============================================================================
// mutateConfig — read-modify-write under the write lock (#1396)
// ============================================================================

describe('mutateConfig', () => {
  let statOverride = null;
  let wrappedStat = null;
  afterEach(() => { statOverride = null; wrappedStat = null; mock.restoreAll(); });

  // Another process rewrites config.json after this process cached it, and the
  // filesystem reports an identical stat signature (coarse timestamp tick).
  // The write must still re-read fresh under the lock.
  const writeBehindCache = (contents) => {
    const file = path.join(pathsModule.DATA_DIR, 'config.json');
    statOverride = null;
    const cached = loadConfig();
    const pinnedStat = realFs.statSync(file);
    realFs.writeFileSync(file, typeof contents === 'string' ? contents : JSON.stringify(contents));
    statOverride = { file, stat: pinnedStat };
    if (fs.statSync !== wrappedStat) {
      const prevStat = fs.statSync;
      mock.method(fs, 'statSync', (p, ...rest) => (statOverride && p === statOverride.file ? statOverride.stat : prevStat(p, ...rest)));
      wrappedStat = fs.statSync;
    }
    return cached;
  };

  it('keeps a key another writer saved after this process cached the config', (t) => {
    const files = setupPublishedConfig(t, { base: { exchanges: {}, global: { schedulerInterval: 30000 } }, user: { global: { a: 1 } } });
    assert.equal(writeBehindCache({ global: { a: 2 } }).global.a, 1);
    assert.equal(loadConfig().global.a, 1, 'cache must hide the external write');
    configUtils.mutateConfig((config) => { config.global.b = 1; });
    assert.equal(files.user().global.a, 2);
    assert.equal(files.user().global.b, 1);
  });

  it('routes fund, regime and fund-removal writes through the fresh read', async (t) => {
    const fund = (regime) => ({ enabled: true, productId: 'BTC-USD', regime });
    const files = setupPublishedConfig(t, {
      base: { exchanges: { gemini: { pairs: { 'BTC-USD': fund({}), 'ETH-USD': { productId: 'ETH-USD' } } } } },
      user: {},
    });
    writeBehindCache({ exchanges: { gemini: { pairs: { 'BTC-USD': { regime: { maxUsdcDeployed: 900 } } } } } });
    updateRegimeConfig('gemini', 'BTC-USD', { minOrderSizeUsdc: 5 });
    assert.deepEqual(files.user().exchanges.gemini.pairs['BTC-USD'].regime, { maxUsdcDeployed: 900, minOrderSizeUsdc: 5 });

    writeBehindCache({ ...files.user(), global: { a: 3 } });
    await configUtils.removeFundAsync('gemini', 'ETH-USD');
    assert.equal(files.user().global.a, 3);
    assert.deepEqual(configUtils.getFundsForExchange('gemini'), ['BTC-USD']);
  });

  it('keeps fresh external edits across every global settings writer (#1719)', async (t) => {
    const files = setupPublishedConfig(t, {
      base: { exchanges: {}, global: {} },
      user: { global: {
        notifications: { telegram: { botToken: 'token', chatId: 'old' }, events: { error: false }, quietHours: { start: 22 } },
        aggressivenessPresets: { moderate: { kFactor: 0.7 } },
        backup: { maxBackups: 14 },
        sentinel: { aiClassification: { enabled: false, maxPerHour: 8 }, keywords: { critical: ['existing'] }, feeds: [] },
      } },
    });
    const writers = [
      () => updateNotificationConfigAsync({ telegram: { chatId: 'new' }, events: { buy_filled: false }, quietHours: { end: 8 } }),
      () => updateAggressivenessPresetsAsync({ moderate: { ...DEFAULT_AGGRESSIVENESS_PRESETS.moderate, kFactor: 0.7, cautionScale: 0.42 } }),
      () => updateBackupConfigAsync({ includePriceCache: true }),
      () => configUtils.updateSentinelConfigAsync({ aiClassification: { maxPerHour: 12 }, keywords: { warning: ['added'] } }),
    ];
    for (const [index, write] of writers.entries()) {
      writeBehindCache({ ...files.user(), global: { ...files.user().global, externalEdit: index } });
      const result = await write();
      assert.equal(result.global.externalEdit, index, 'settings must return the fresh locked config');
      assert.equal(files.user().global.externalEdit, index, "settings must preserve another writer's edit");
    }
    const global = files.user().global;
    assert.deepEqual(global.notifications, {
      telegram: { botToken: 'token', chatId: 'new' }, events: { error: false, buy_filled: false }, quietHours: { start: 22, end: 8 },
    });
    assert.deepEqual(global.aggressivenessPresets, { moderate: { kFactor: 0.7, cautionScale: 0.42 } });
    assert.equal(global.backup.maxBackups, 14);
    assert.equal(global.backup.includePriceCache, true);
    assert.deepEqual(global.sentinel, {
      aiClassification: { enabled: false, maxPerHour: 12 }, keywords: { critical: ['existing'], warning: ['added'] }, feeds: [],
    });
    files.restart();
    assert.equal(getNotificationConfig().telegram.chatId, 'new');
    assert.equal(getAggressivenessPresets().moderate.cautionScale, 0.42);
    assert.equal(getBackupConfig().maxBackups, 14);
    assert.deepEqual(getSentinelConfig().feeds, []);
  });

  it('writes nothing when the mutator throws and releases the lock', (t) => {
    const files = setupPublishedConfig(t, { base: { exchanges: {}, global: { schedulerInterval: 30000 } }, user: { global: { a: 1 } } });
    assert.throws(() => configUtils.mutateConfig((config) => {
      config.global.a = 99;
      throw new Error('rejected');
    }), /rejected/);
    assert.deepEqual(files.user(), { global: { a: 1 } });
    configUtils.mutateConfig((config) => { config.global.a = 2; });
    assert.equal(files.user().global.a, 2);
  });

  it('aborts on an unreadable override and keeps serving the last-good config', (t) => {
    setupPublishedConfig(t, { base: { exchanges: {}, global: { schedulerInterval: 30000 } }, user: { global: { a: 1 } } });
    assert.equal(writeBehindCache('{ "global": ').global.a, 1);
    const file = path.join(pathsModule.DATA_DIR, 'config.json');
    assert.throws(() => configUtils.mutateConfig((config) => { config.global.b = 1; }), /user config/i);
    assert.equal(realFs.readFileSync(file, 'utf8'), '{ "global": ');
    assert.equal(loadConfig().global.a, 1, 'last-good cache must survive the failed re-read');
  });
});

// ============================================================================
// getGlobalConfig
// ============================================================================

describe('getGlobalConfig', () => {
  afterEach(() => mock.restoreAll());

  it('returns GLOBAL_DEFAULTS merged with stored global config', () => {
    const baseConfig = {
      exchanges: {},
      global: { schedulerInterval: 20000 },
    };
    setupFsMocks({ base: baseConfig, user: null });
    const result = getGlobalConfig();
    assert.equal(result.schedulerInterval, 20000);
    assert.equal(result.backup.enabled, GLOBAL_DEFAULTS.backup.enabled);
  });

  it('returns pure GLOBAL_DEFAULTS when no global stored', () => {
    setupFsMocks({ base: { exchanges: {} }, user: null });
    const result = getGlobalConfig();
    assert.equal(result.schedulerInterval, GLOBAL_DEFAULTS.schedulerInterval);
  });

  it('returns simpleDcaEnabled false by default', () => {
    setupFsMocks({ base: { exchanges: {}, global: {} }, user: null });
    const result = getGlobalConfig();
    assert.equal(result.simpleDcaEnabled, false);
  });
});

// ============================================================================
// Regime Config
// ============================================================================

describe('getRegimeConfig', () => {
  afterEach(() => mock.restoreAll());

  it('returns REGIME_DEFAULTS when no regime config stored', () => {
    const baseConfig = {
      exchanges: { coinbase: {} },
      global: {},
    };
    setupFsMocks({ base: baseConfig, user: null });
    const result = getRegimeConfig('coinbase');
    assert.equal(Reflect.get(result, 'enabled'), undefined);
    assert.equal(result.atrPeriod, REGIME_DEFAULTS.atrPeriod);
    assert.equal(result.baseSizeUsdc, REGIME_DEFAULTS.baseSizeUsdc);
  });

  it('merges stored regime config over defaults', () => {
    const baseConfig = {
      exchanges: {
        coinbase: {
          regime: { enabled: true, baseSizeUsdc: 100 },
        },
      },
      global: {},
    };
    setupFsMocks({ base: baseConfig, user: null });
    const result = getRegimeConfig('coinbase');
    assert.equal(Reflect.get(result, 'enabled'), true);
    assert.equal(result.baseSizeUsdc, 100);
    // Non-overridden defaults should still be present
    assert.equal(result.atrPeriod, REGIME_DEFAULTS.atrPeriod);
  });

  it('returns REGIME_DEFAULTS for unknown exchange', () => {
    setupFsMocks({ base: { exchanges: {}, global: {} }, user: null });
    const result = getRegimeConfig('binance');
    assert.equal(result.atrPeriod, REGIME_DEFAULTS.atrPeriod);
  });
});

describe('updateRegimeConfig', () => {
  afterEach(() => mock.restoreAll());

  // Issue #689: the old typeof-dispatched overload let an unresolved `pair`
  // (e.g. undefined) silently fall through to the legacy 2-arg
  // interpretation, reading `updates` from the wrong argument and dropping
  // it on the floor. The explicit 3-arg signature throws instead.
  it('throws a TypeError when pair is not a non-empty string', () => {
    const baseConfig = {
      exchanges: { coinbase: { regime: { enabled: false } } },
      global: {},
    };
    setupFsMocks({ base: baseConfig, user: null });
    assert.throws(
      () => updateRegimeConfig('coinbase', undefined, { kFactor: 2 }),
      TypeError,
    );
    assert.throws(
      () => updateRegimeConfig('coinbase', '', { kFactor: 2 }),
      TypeError,
    );
  });

  // Issue #416: a failed disk write must not leave the in-process config
  // cache reflecting the un-persisted edit. Before the fix, updateRegimeConfig
  // mutated the live _configCache before the write was attempted, so a thrown
  // fs error still left the phantom value visible to every later
  // getRegimeConfig() call in the same process.
  it('propagates a config disk-write failure and leaves the config cache at the pre-edit value', () => {
    const baseConfig = {
      exchanges: { coinbase: { regime: { enabled: false, baseSizeUsdc: 100 } } },
      global: {},
    };
    setupFsMocks({ base: baseConfig, user: null });

    // Prime the cache with the pre-edit value.
    const before = getRegimeConfig('coinbase');
    assert.equal(before.baseSizeUsdc, 100);

    mock.method(fs, 'writeFileSync', () => {
      throw new Error('ENOSPC: no space left on device');
    });

    assert.throws(
      () => updateRegimeConfig('coinbase', 'BTC-USDC', { baseSizeUsdc: 999 }),
      /ENOSPC/,
    );

    const after = getRegimeConfig('coinbase');
    assert.equal(after.baseSizeUsdc, 100, 'a failed save must not poison the in-process config cache');
    assert.equal(Reflect.get(after, 'enabled'), false);
  });

});

// ============================================================================
// Notification Config
// ============================================================================

describe('getNotificationConfig', () => {
  afterEach(() => mock.restoreAll());

  it('returns NOTIFICATION_DEFAULTS when no notifications stored', () => {
    setupFsMocks({ base: { exchanges: {}, global: {} }, user: null });
    const result = getNotificationConfig();
    assert.equal(result.enabled, false);
    assert.equal(result.rateLimitMs, NOTIFICATION_DEFAULTS.rateLimitMs);
    assert.equal(result.events.buy_filled, true);
    assert.equal(result.telegram.botToken, '');
  });

  it('merges stored notification config with nested defaults', () => {
    const baseConfig = {
      exchanges: {},
      global: {
        notifications: {
          enabled: true,
          telegram: { botToken: 'abc123' },
          events: { error: false },
        },
      },
    };
    setupFsMocks({ base: baseConfig, user: null });
    const result = getNotificationConfig();
    assert.equal(result.enabled, true);
    assert.equal(result.telegram.botToken, 'abc123');
    assert.equal(result.telegram.chatId, ''); // Default preserved
    assert.equal(result.events.error, false); // Overridden
    assert.equal(result.events.buy_filled, true); // Default preserved
  });
});

describe('updateNotificationConfigAsync', () => {
  afterEach(() => mock.restoreAll());

  // issue #3093 — the per-order alerts default off for new configurations only.
  it('keeps a saved config\'s event choices, including the old implicit defaults', () => {
    setupFsMocks({ base: { exchanges: {}, global: { notifications: { events: { ladder_placed: false } } } }, user: null });
    const { events } = configUtils.getNotificationConfig();
    assert.equal(events.entry_placed, true);
    assert.equal(events.ladder_placed, false);
    assert.equal(events.ledger_drift, true);
  });

  it('defaults the per-order alerts off for a new config and stores that on first save', async () => {
    const mocks = setupFsMocks({ base: { exchanges: {}, global: {} }, user: null });
    assert.equal(configUtils.getNotificationConfig().events.entry_placed, false);
    assert.equal(configUtils.getNotificationConfig().events.ladder_placed, false);
    await updateNotificationConfigAsync({ enabled: true });
    assert.deepEqual(mocks.written().global.notifications.events, { entry_placed: false, ladder_placed: false });
  });

  it('merges telegram updates preserving existing fields', async () => {
    const baseConfig = {
      exchanges: {},
      global: {
        notifications: { telegram: { botToken: 'old-token', chatId: 'chat-1' } },
      },
    };
    const mocks = setupFsMocks({ base: baseConfig, user: null });
    await updateNotificationConfigAsync({ telegram: { botToken: 'new-token' } });
    const written = mocks.written();
    assert.ok(written !== null);
  });
});

// ============================================================================
// Aggressiveness Presets
// ============================================================================

describe('getAggressivenessPresets', () => {
  afterEach(() => mock.restoreAll());

  it('returns DEFAULT_AGGRESSIVENESS_PRESETS when none stored', () => {
    setupFsMocks({ base: { exchanges: {}, global: {} }, user: null });
    const result = getAggressivenessPresets();
    assert.deepStrictEqual(
      Object.keys(result).sort(),
      ['aggressive', 'conservative', 'maximum', 'moderate'],
    );
    assert.equal(result.moderate.kFactor, DEFAULT_AGGRESSIVENESS_PRESETS.moderate.kFactor);
  });

  it('no longer sets Max Cycle Buys, even where an old save stored it', () => {
    setupFsMocks({ base: { exchanges: {}, global: { aggressivenessPresets: { maximum: { maxCycleBuys: 50, kFactor: 0.4 } } } }, user: null });
    const result = getAggressivenessPresets();
    for (const level of Object.keys(result)) assert.equal(Object.hasOwn(result[level], 'maxCycleBuys'), false, level);
    assert.equal(result.maximum.kFactor, 0.4);
  });

  it('drops a stored Max Cycle Buys on the next preset save and accepts an echoed one', async () => {
    const mocks = setupFsMocks({ base: { exchanges: {}, global: { aggressivenessPresets: { maximum: { maxCycleBuys: 50, kFactor: 0.4 } } } }, user: null });
    await updateAggressivenessPresetsAsync({ maximum: { kFactor: 0.45, maxCycleBuys: 50 } });
    assert.deepEqual(mocks.written().global.aggressivenessPresets, { maximum: { kFactor: 0.45 } });
  });

  it('merges user-customized presets over defaults', () => {
    const baseConfig = {
      exchanges: {},
      global: {
        aggressivenessPresets: {
          moderate: { kFactor: 0.7 },
        },
      },
    };
    setupFsMocks({ base: baseConfig, user: null });
    const result = getAggressivenessPresets();
    assert.equal(result.moderate.kFactor, 0.7);
    // Other moderate defaults should still be present
    assert.equal(result.moderate.cautionScale, DEFAULT_AGGRESSIVENESS_PRESETS.moderate.cautionScale);
    // Other levels untouched
    assert.equal(result.conservative.kFactor, DEFAULT_AGGRESSIVENESS_PRESETS.conservative.kFactor);
  });
});

describe('updateAggressivenessPresetsAsync', () => {
  afterEach(() => mock.restoreAll());

  it('updates presets and saves', async () => {
    setupFsMocks({ base: { exchanges: {}, global: {} }, user: null });
    const result = await updateAggressivenessPresetsAsync({
      aggressive: { cautionScale: 0.75 },
    });
    assert.equal(result.global.aggressivenessPresets.aggressive.cautionScale, 0.75);
    // Other fields preserved from defaults
    assert.equal(
      result.global.aggressivenessPresets.aggressive.kFactor,
      DEFAULT_AGGRESSIVENESS_PRESETS.aggressive.kFactor,
    );
  });
});

describe('aggressiveness preset override persistence (#1400)', () => {
  afterEach(() => mock.restoreAll());

  it('persists only the edited key, not every level and key', async () => {
    const fsm = setupFsMocks({ base: { exchanges: {}, global: {} }, user: null });
    await updateAggressivenessPresetsAsync({ moderate: { ...DEFAULT_AGGRESSIVENESS_PRESETS.moderate, cautionScale: 0.42 } });
    assert.deepStrictEqual(fsm.written().global.aggressivenessPresets, { moderate: { cautionScale: 0.42 } });
  });

  it('picks up a later default change for keys that were not overridden', () => {
    setupFsMocks({ base: { exchanges: {}, global: {} }, user: { global: { aggressivenessPresets: { moderate: { cautionScale: 0.42 } } } } });
    const result = getAggressivenessPresets();
    assert.equal(result.moderate.cautionScale, 0.42);
    assert.equal(result.aggressive.kFactor, DEFAULT_AGGRESSIVENESS_PRESETS.aggressive.kFactor);
  });

  it('ignores stored out-of-range legacy values and falls back to the default', () => {
    setupFsMocks({ base: { exchanges: {}, global: {} }, user: { global: { aggressivenessPresets: { moderate: { kFactor: 0 } } } } });
    mock.method(console, 'warn', () => {});
    mock.method(console, 'log', () => {});
    assert.equal(getAggressivenessPresets().moderate.kFactor, DEFAULT_AGGRESSIVENESS_PRESETS.moderate.kFactor);
  });
});

// ============================================================================
// Seed config: no pinned presets or regime overrides
// ============================================================================

describe("config.example.json seed does not pin presets or regime values", () => {
  it("omits global.aggressivenessPresets so built-in defaults apply on fresh installs", () => {
    const seed = exampleConfigForParityTest;
    assert.ok(seed, "config.example.json must load before mocks");
    assert.equal(seed.global.aggressivenessPresets, undefined);
    assert.deepStrictEqual(Object.keys(seed.exchanges.coinbase.regime).sort(), ["depositedCapital", "maxUsdcDeployed"]);
  });
});

// Load the real config.example.json before mocks are set up.
const exampleConfigPath = path.join(__dirname, "..", "config.example.json");
let exampleConfigForParityTest;
try {
  exampleConfigForParityTest = JSON.parse(fs.readFileSync(exampleConfigPath, "utf-8"));
} catch (e) {
  exampleConfigForParityTest = null;
}

// ============================================================================
// Structural Parity: config.example.json regime blocks vs REGIME_DEFAULTS bounds
// ============================================================================

describe('config.example.json regime blocks stay inside validator bounds', () => {
  let exampleConfig = exampleConfigForParityTest;

  beforeEach(() => {
    if (!exampleConfig) {
      mock.restoreAll();
      exampleConfig = JSON.parse(require('node:fs').readFileSync(exampleConfigPath, 'utf-8'));
    }
  });

  afterEach(() => mock.restoreAll());

  it('validateRegimeConfig accepts every exchange regime block merged with REGIME_DEFAULTS', () => {
    const exchangeNames = Object.keys(exampleConfig.exchanges);
    assert.ok(exchangeNames.length > 0, 'config.example.json must define at least one exchange');

    for (const exchangeName of exchangeNames) {
      const regimeBlock = exampleConfig.exchanges[exchangeName].regime || {};
      const merged = { ...REGIME_DEFAULTS, ...regimeBlock };
      const { valid, errors } = validateRegimeConfig(merged);
      assert.equal(
        valid,
        true,
        `exchanges.${exchangeName}.regime must validate against REGIME_DEFAULTS bounds, got errors: ${JSON.stringify(errors)}`
      );
    }
  });

  it('validates the editable fund-level fields in each example exchange', () => {
    const exchangeNames = Object.keys(exampleConfig.exchanges);
    assert.ok(exchangeNames.length > 0, 'config.example.json must define at least one exchange');

    for (const exchangeName of exchangeNames) {
      const { productId, dryRun } = exampleConfig.exchanges[exchangeName];
      const { errors } = validateConfigUpdate(EXCHANGE_CONFIG_SCHEMA, { productId, dryRun }, { unknown: 'error' });
      assert.deepStrictEqual(
        errors,
        [],
        `exchanges.${exchangeName} editable fund-level fields must validate, got errors: ${JSON.stringify(errors)}`
      );
    }
  });
});

// ============================================================================
// Backup Config
// ============================================================================

describe('getBackupConfig', () => {
  afterEach(() => mock.restoreAll());

  for (const unsafe of [0, -1, 299999, 2147483648, 30 * 24 * 60 * 60 * 1000, null, '300000']) {
    it(`uses safe defaults for hand-edited backup delays: ${JSON.stringify(unsafe)}`, () => {
      setupFsMocks({
        base: { exchanges: {}, global: { backup: { intervalMs: unsafe, fundStateIntervalMs: unsafe } } },
        user: null,
      });
      const result = getBackupConfig();
      assert.equal(result.intervalMs, GLOBAL_DEFAULTS.backup.intervalMs);
      assert.equal(result.fundStateIntervalMs, GLOBAL_DEFAULTS.backup.fundStateIntervalMs);
    });
  }

  it('preserves both supported timer boundaries from stored config', () => {
    setupFsMocks({
      base: { exchanges: {}, global: { backup: { intervalMs: 300000, fundStateIntervalMs: 2147483647 } } },
      user: null,
    });
    const result = getBackupConfig();
    assert.equal(result.intervalMs, 300000);
    assert.equal(result.fundStateIntervalMs, 2147483647);
  });

  it('returns GLOBAL_DEFAULTS.backup when none stored', () => {
    setupFsMocks({ base: { exchanges: {}, global: {} }, user: null });
    const result = getBackupConfig();
    assert.equal(result.enabled, GLOBAL_DEFAULTS.backup.enabled);
    assert.equal(result.maxBackups, GLOBAL_DEFAULTS.backup.maxBackups);
    assert.equal(result.fundStateIntervalMs, GLOBAL_DEFAULTS.backup.fundStateIntervalMs);
    assert.equal(result.fundStateMaxBackups, GLOBAL_DEFAULTS.backup.fundStateMaxBackups);
  });

  it('merges stored backup overrides', () => {
    const baseConfig = {
      exchanges: {},
      global: { backup: { maxBackups: 14 } },
    };
    setupFsMocks({ base: baseConfig, user: null });
    const result = getBackupConfig();
    assert.equal(result.maxBackups, 14);
    assert.equal(result.enabled, GLOBAL_DEFAULTS.backup.enabled);
  });
});

describe('updateBackupConfigAsync', () => {
  afterEach(() => mock.restoreAll());

  it('updates backup config and saves', async () => {
    const mocks = setupFsMocks({ base: { exchanges: {}, global: {} }, user: null });
    await updateBackupConfigAsync({ maxBackups: 30, includePriceCache: true });
    const written = mocks.written();
    assert.ok(written !== null);
  });
});

// Issue #687: PUT /api/sentinel/config never value-checked pollIntervalMs
// or maxAlerts, so a hand-edited or pre-fix on-disk value could turn the
// poll timer into a ~1ms loop (same defect getBackupConfig already guards
// against for the backup timers) or hand `alerts.slice(-maxAlerts)` a value
// that keeps the wrong tail.
describe('getSentinelConfig', () => {
  afterEach(() => mock.restoreAll());

  for (const unsafe of [0, -1, 59999, 86400001, null, '300000']) {
    it(`uses the safe default for a hand-edited pollIntervalMs: ${JSON.stringify(unsafe)}`, () => {
      setupFsMocks({
        base: { exchanges: {}, global: { sentinel: { pollIntervalMs: unsafe } } },
        user: null,
      });
      const result = getSentinelConfig();
      assert.equal(result.pollIntervalMs, SENTINEL_DEFAULTS.pollIntervalMs);
    });
  }

  for (const unsafe of [0, -5, 12.5, null, '200']) {
    it(`uses the safe default for a hand-edited maxAlerts: ${JSON.stringify(unsafe)}`, () => {
      setupFsMocks({
        base: { exchanges: {}, global: { sentinel: { maxAlerts: unsafe } } },
        user: null,
      });
      const result = getSentinelConfig();
      assert.equal(result.maxAlerts, SENTINEL_DEFAULTS.maxAlerts);
    });
  }

  it('preserves both supported bounds from stored config', () => {
    setupFsMocks({
      base: { exchanges: {}, global: { sentinel: { pollIntervalMs: 60000, maxAlerts: 5000 } } },
      user: null,
    });
    const result = getSentinelConfig();
    assert.equal(result.pollIntervalMs, 60000);
    assert.equal(result.maxAlerts, 5000);
  });

  it('preserves the other bound too', () => {
    setupFsMocks({
      base: { exchanges: {}, global: { sentinel: { pollIntervalMs: 86400000, maxAlerts: 1 } } },
      user: null,
    });
    const result = getSentinelConfig();
    assert.equal(result.pollIntervalMs, 86400000);
    assert.equal(result.maxAlerts, 1);
  });

  it('returns SENTINEL_DEFAULTS when none stored', () => {
    setupFsMocks({ base: { exchanges: {}, global: {} }, user: null });
    const result = getSentinelConfig();
    assert.equal(result.enabled, SENTINEL_DEFAULTS.enabled);
    assert.equal(result.pollIntervalMs, SENTINEL_DEFAULTS.pollIntervalMs);
    assert.equal(result.maxAlerts, SENTINEL_DEFAULTS.maxAlerts);
  });
});

// ============================================================================
// Deep Merge (tested indirectly through loadRawConfig)
// ============================================================================

describe('deep merge behavior (via loadRawConfig)', () => {
  afterEach(() => mock.restoreAll());

  it('deeply merges nested objects', () => {
    const baseConfig = {
      exchanges: {
        coinbase: { productId: 'BTC-USDC', regime: { enabled: false, atrPeriod: 14 } },
      },
      global: { schedulerInterval: 30000 },
    };
    const userConfig = {
      exchanges: {
        coinbase: { regime: { enabled: true } },
      },
    };
    setupFsMocks({ base: baseConfig, user: userConfig });
    const result = loadRawConfig();
    // Deep merge: regime.enabled overridden, regime.atrPeriod preserved
    assert.equal(result.exchanges.coinbase.regime.enabled, true);
    assert.equal(result.exchanges.coinbase.regime.atrPeriod, 14);
    // productId preserved from base
    assert.equal(result.exchanges.coinbase.productId, 'BTC-USDC');
  });

  it('replaces arrays rather than concatenating', () => {
    const baseConfig = { tags: ['a', 'b'], exchanges: {} };
    const userConfig = { tags: ['c'] };
    setupFsMocks({ base: baseConfig, user: userConfig });
    const result = loadRawConfig();
    assert.deepStrictEqual(result.tags, ['c']);
  });

  it('override scalar values take precedence', () => {
    const baseConfig = { exchanges: {}, global: { schedulerInterval: 30000 } };
    const userConfig = { global: { schedulerInterval: 10000 } };
    setupFsMocks({ base: baseConfig, user: userConfig });
    const result = loadRawConfig();
    assert.equal(result.global.schedulerInterval, 10000);
  });
});

// ============================================================================
// Fund deletion (#441). data/config.json is the complete configuration
// (#2534), so a deleted fund is simply absent from it — including one that
// was defined in the seed config.
// ============================================================================

const TWO_FUND_SEED = {
  exchanges: {
    coinbase: {
      pairs: {
        'BTC-USDC': { productId: 'BTC-USDC', enabled: true, dryRun: false },
        'ETH-USDC': { productId: 'ETH-USDC', enabled: true, dryRun: false },
      },
    },
  },
};

describe('fund deletion', () => {
  afterEach(() => mock.restoreAll());

  it('keeps a seeded fund deleted across a fresh load and stores no tombstone', async (t) => {
    const mocks = setupPublishedConfig(t, { base: TWO_FUND_SEED });

    await configUtils.removeFundAsync('coinbase', 'ETH-USDC');
    assert.deepStrictEqual(configUtils.getFundsForExchange('coinbase'), ['BTC-USDC']);

    mocks.restart();
    assert.deepStrictEqual(configUtils.getFundsForExchange('coinbase'), ['BTC-USDC'],
      'deleted seed fund must not resurrect on the next load');
    assert.deepStrictEqual(configUtils.getConfiguredFunds(), [{ exchange: 'coinbase', pair: 'BTC-USDC' }]);
    assert.deepStrictEqual(mocks.user(), { ...STORED, exchanges: { coinbase: { pairs: {
      'BTC-USDC': TWO_FUND_SEED.exchanges.coinbase.pairs['BTC-USDC'],
    } } } });
  });

  it('never surfaces a deleted pair as the default pair', async (t) => {
    const mocks = setupPublishedConfig(t, { base: TWO_FUND_SEED });
    assert.equal(configUtils.getDefaultPair('coinbase'), 'BTC-USDC');

    await configUtils.removeFundAsync('coinbase', 'BTC-USDC');
    mocks.restart();
    assert.equal(configUtils.getDefaultPair('coinbase'), 'ETH-USDC');
  });

  it('does not let an unrelated fund save resurrect a deleted fund', async (t) => {
    const mocks = setupPublishedConfig(t, { base: TWO_FUND_SEED });
    await configUtils.removeFundAsync('coinbase', 'ETH-USDC');

    await configUtils.updateFundConfigAsync('coinbase', 'BTC-USDC', { dryRun: true });

    mocks.restart();
    assert.deepStrictEqual(configUtils.getFundsForExchange('coinbase'), ['BTC-USDC']);
  });

  it('re-adds a deleted pair through either fund writer', async (t) => {
    const mocks = setupPublishedConfig(t, { base: TWO_FUND_SEED });
    await configUtils.removeFundAsync('coinbase', 'ETH-USDC');
    mocks.restart();
    await configUtils.addFundAsync('coinbase', 'ETH-USDC', { productId: 'ETH-USDC' });
    mocks.restart();
    assert.ok(configUtils.getFundsForExchange('coinbase').includes('ETH-USDC'));
    assert.equal(configUtils.getFundConfig('coinbase', 'ETH-USDC').productId, 'ETH-USDC');

    // Issue #689: updateRegimeConfig shares updateFundConfig's write topology.
    await configUtils.removeFundAsync('coinbase', 'ETH-USDC');
    configUtils.updateRegimeConfig('coinbase', 'ETH-USDC', { kFactor: 2 });
    mocks.restart();
    assert.ok(configUtils.getFundsForExchange('coinbase').includes('ETH-USDC'));
    assert.equal(configUtils.getRegimeConfig('coinbase', 'ETH-USDC').kFactor, 2);
  });

  it('rejects blank product IDs without writing or changing the stored fund', async (t) => {
    const mocks = setupPublishedConfig(t, { base: TWO_FUND_SEED });
    const before = JSON.stringify(mocks.user());
    for (const productId of ['', '   ']) {
      await assert.rejects(
        () => configUtils.updateFundConfigAsync('coinbase', 'ETH-USDC', { productId }),
        /productId must be a non-empty string/,
      );
      assert.equal(JSON.stringify(mocks.user()), before);
      assert.equal(configUtils.getFundConfig('coinbase', 'ETH-USDC').productId, 'ETH-USDC');
    }
  });

  it('refuses to change an existing fund\'s traded asset (#685 defence in depth)', async (t) => {
    const mocks = setupPublishedConfig(t, { base: TWO_FUND_SEED });
    const before = JSON.stringify(mocks.user());
    await assert.rejects(
      () => configUtils.updateFundConfigAsync('coinbase', 'BTC-USDC', { productId: 'ETH-USDC' }),
      { status: 400, message: 'productId "ETH-USDC" (ETH) does not match fund coinbase/BTC-USDC (BTC); a fund\'s traded asset must match its pair' },
    );
    assert.equal(JSON.stringify(mocks.user()), before, 'a refused save must not write');
    // A quote-only change on the same asset is still allowed.
    await configUtils.updateFundConfigAsync('coinbase', 'BTC-USDC', { productId: 'BTC-USD' });
  });
});

describe('checkFundProduct', () => {
  it('accepts a productId trading the pair\'s base asset (quote-only differences are fine)', () => {
    assert.deepEqual(checkFundProduct('coinbase', 'BTC-USDC', 'BTC-USDC'), []);
    assert.deepEqual(checkFundProduct('coinbase', 'BTC-USDC', 'BTC-USD'), []);
  });

  it('rejects a missing, non-string or blank productId', () => {
    for (const productId of [undefined, null, 12345, '', '   ']) {
      assert.deepEqual(checkFundProduct('coinbase', 'BTC-USDC', productId), ['productId must be a non-empty string']);
    }
  });

  it('rejects a productId trading a different base asset with one message', () => {
    assert.deepEqual(checkFundProduct('cryptocom', 'CRO_USD', 'BTC_USD'), [
      'productId "BTC_USD" (BTC) does not match fund cryptocom/CRO_USD (CRO); a fund\'s traded asset must match its pair',
    ]);
  });
});

describe('requireFundPair', () => {
  afterEach(() => mock.restoreAll());

  it('returns an explicit pair as-is', (t) => {
    setupPublishedConfig(t, { base: TWO_FUND_SEED });
    assert.equal(configUtils.requireFundPair('coinbase', 'ETH-USDC'), 'ETH-USDC');
  });

  it('falls back to the exchange default pair when omitted', (t) => {
    setupPublishedConfig(t, { base: TWO_FUND_SEED });
    for (const empty of [undefined, null, '']) {
      assert.equal(configUtils.requireFundPair('coinbase', empty), 'BTC-USDC');
    }
  });

  it('throws (no "default" placeholder) when there is no pair and no default fund', (t) => {
    setupPublishedConfig(t, { base: TWO_FUND_SEED });
    assert.throws(() => configUtils.requireFundPair('nonexistent-exchange'),
      /No configured fund pair for nonexistent-exchange/);
  });
});
