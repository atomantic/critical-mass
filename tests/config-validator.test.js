// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { sanitizeRegimeConfig } = require('../src/config/config-validator');
const { validateConfigUpdate } = require('../src/schema-validate');
const { EXCHANGE_CONFIG_SCHEMA } = require('../src/config/settings/exchange');
const { PRESETS_CONFIG_SCHEMA } = require('../src/config/settings/aggressiveness');
const AGGRESSIVENESS_SCHEMA = PRESETS_CONFIG_SCHEMA.moderate.fields;

const { DEFAULT_AGGRESSIVENESS_PRESETS, PRESET_KEYS, PRESET_FIELD_RULES, LEGACY_PRESET_FIELD_RULES } = require('../src/config/regime-preset-contract');

describe('validateConfigUpdate', () => {
  it('returns empty value and error for non-object input', () => {
    for (const bad of [null, undefined, 'str', 42, true, [1, 2]]) {
      const { value, errors } = validateConfigUpdate(EXCHANGE_CONFIG_SCHEMA, bad);
      assert.deepStrictEqual(value, {});
      assert.equal(errors.length, 1);
      assert.match(errors[0], /must be an object/);
    }
  });

  it('passes through all three editable fund fields', () => {
    const update = { regime: { baseSizeUsdc: 50 }, dryRun: false, productId: 'BTC-USD' };
    const { value, errors } = validateConfigUpdate(EXCHANGE_CONFIG_SCHEMA, update);
    assert.deepStrictEqual(errors, []);
    assert.deepStrictEqual(value, update);
    assert.deepStrictEqual(Object.keys(EXCHANGE_CONFIG_SCHEMA).sort(), Object.keys(update).sort());
  });

  it('rejects empty and whitespace-only product IDs', () => {
    for (const productId of ['', '   ']) {
      const { value, errors } = validateConfigUpdate(EXCHANGE_CONFIG_SCHEMA, { productId });
      assert.deepStrictEqual(value, {});
      assert.deepStrictEqual(errors, ['productId: must be a non-empty string']);
    }
  });

  it('silently drops unknown fields in the default mode', () => {
    const { value, errors } = validateConfigUpdate(EXCHANGE_CONFIG_SCHEMA, {
      dryRun: true,
      __proto__injected: true,
      hackField: 'evil',
    });
    assert.deepStrictEqual(errors, []);
    assert.deepStrictEqual(value, { dryRun: true });
  });

  it('rejects wrong types with error messages', () => {
    const { value, errors } = validateConfigUpdate(EXCHANGE_CONFIG_SCHEMA, {
      dryRun: 'yes',
      productId: 123,
    });
    assert.deepStrictEqual(errors, ['dryRun: expected boolean, got string', 'productId: expected string, got number']);
    assert.deepStrictEqual(value, {});
  });

  it('covers exactly the declared preset keys and preserves every complete preset', () => {
    const declaredKeys = [...new Set(Object.values(DEFAULT_AGGRESSIVENESS_PRESETS).flatMap(Object.keys))].sort();
    assert.deepStrictEqual([...PRESET_KEYS].sort(), declaredKeys);
    assert.deepStrictEqual(Object.keys(PRESET_FIELD_RULES).sort(), declaredKeys);
    for (const [level, preset] of Object.entries(DEFAULT_AGGRESSIVENESS_PRESETS)) {
      const { value, errors } = validateConfigUpdate(AGGRESSIVENESS_SCHEMA, preset);
      assert.deepStrictEqual(errors, [], level);
      assert.deepStrictEqual(value, preset, level);
    }
  });

  it('accepts shared boundaries and rejects invalid values for every canonical field', () => {
    for (const key of PRESET_KEYS) {
      const { min, max, exclusiveMin } = PRESET_FIELD_RULES[key];
      for (const boundary of [exclusiveMin ? 0.001 : min, max]) {
        const result = validateConfigUpdate(AGGRESSIVENESS_SCHEMA, { [key]: boundary });
        assert.deepStrictEqual(result.errors, [], key);
        assert.deepStrictEqual(result.value, { [key]: boundary });
      }
      const above = max === Number.MAX_VALUE ? [] : [max + 1];
      for (const invalid of [min - 1, ...above, NaN, Infinity, -Infinity, null, '2', true]) {
        const result = validateConfigUpdate(AGGRESSIVENESS_SCHEMA, { [key]: invalid });
        assert.equal(result.errors.length, 1, key);
        assert.deepStrictEqual(result.value, {});
      }
    }
  });

  it('rejects the same unusable values at save and at application', () => {
    for (const update of [{ kFactor: 0 }, { minIntervalMs: 999 }, { maxIntervalMs: 2_147_483_648 }, { maxCycleBuys: 0 }]) {
      assert.equal(validateConfigUpdate(AGGRESSIVENESS_SCHEMA, update).errors.length, 1);
    }
  });

  it('keeps legacy schema-only keys separate and preserves unknown-key behavior', () => {
    const legacy = { targetMarkup: 0.1, minMarkup: 0.01, maxMarkup: 1, sizeMultiplier: 2 };
    assert.deepStrictEqual(Object.keys(LEGACY_PRESET_FIELD_RULES).sort(), Object.keys(legacy).sort());
    const presetKeys = new Set(/** @type {readonly string[]} */ (PRESET_KEYS));
    assert.ok(Object.keys(legacy).every(key => !presetKeys.has(key)));
    assert.deepStrictEqual(validateConfigUpdate(AGGRESSIVENESS_SCHEMA, { ...legacy, obsolete: 42 }),
      { value: legacy, errors: [] });
    for (const key of Object.keys(legacy)) {
      assert.equal(validateConfigUpdate(AGGRESSIVENESS_SCHEMA, { [key]: -1 }).errors.length, 1);
      assert.equal(validateConfigUpdate(AGGRESSIVENESS_SCHEMA, { [key]: 'bad' }).errors.length, 1);
    }
  });

  it('validates aggressiveness fields correctly', () => {
    const { value, errors } = validateConfigUpdate(AGGRESSIVENESS_SCHEMA, {
      kFactor: 0.5,
      entryOffsetBps: 50,
      cautionScale: 2,
      trendScale: 1.5,
      maxCycleBuys: 10,
    });
    assert.deepStrictEqual(errors, []);
    assert.equal(value.kFactor, 0.5);
    assert.equal(value.entryOffsetBps, 50);
    assert.equal(value.maxCycleBuys, 10);
  });
});

describe('sanitizeRegimeConfig', () => {
  it('keeps canonical regime fields and reports stale keys', () => {
    const result = sanitizeRegimeConfig({ enabled: true, baseSizeUsdc: 25, cancelRateLimitMs: 500, obsoleteField: 1 });
    assert.deepStrictEqual(result.value, { baseSizeUsdc: 25 });
    assert.deepStrictEqual(result.droppedKeys, ['enabled', 'cancelRateLimitMs', 'obsoleteField']);
  });

  it('returns an empty sanitized object for non-object input', () => {
    assert.deepStrictEqual(sanitizeRegimeConfig(null), { value: {}, droppedKeys: [] });
    assert.deepStrictEqual(sanitizeRegimeConfig([]), { value: {}, droppedKeys: [] });
  });
});

describe('regime unknown-to-validated boundary (#495)', () => {
  const { REGIME_DEFAULTS } = require('../src/config/config-schema');
  const { validateRegimeConfig } = require('../src/config/config-validator');
  const { validateAndSanitizeRegimeConfig } = require('../src/config/config-validator');

  for (const [key, defaultValue] of Object.entries(REGIME_DEFAULTS)) {
    const invalid = typeof defaultValue === 'number'
      ? ['oops', '20', {}, [], true, false, null, undefined, NaN, Infinity, -Infinity]
      : typeof defaultValue === 'boolean'
        ? ['true', 1, {}, [], null, undefined]
        : [1, true, {}, [], null, undefined, 'invalid-enum'];
    it('rejects malformed ' + key + ' without a successful value', () => {
      for (const bad of invalid) {
        for (const validate of [validateRegimeConfig, validateAndSanitizeRegimeConfig]) {
          const result = validate({ [key]: bad });
          assert.equal(result.valid, false, key + ': ' + String(bad));
          assert.equal(result.value, undefined);
          assert.ok(result.errors.some(error => error.includes(key)));
        }
      }
    });
  }

  it('rejects non-object containers before sanitizing', () => {
    for (const bad of [null, undefined, true, 20, 'oops', []]) {
      assert.equal(validateRegimeConfig(bad).valid, false);
      assert.equal(validateAndSanitizeRegimeConfig(bad).valid, false);
    }
  });

  it('preserves defaults, empty updates, zero sentinels and unknown-key dropping', () => {
    assert.deepEqual(validateRegimeConfig(REGIME_DEFAULTS).errors, []);
    assert.equal(validateAndSanitizeRegimeConfig(REGIME_DEFAULTS).valid, true);
    for (const value of [{}, {
      maxAssetExposure: 0, depositedCapital: 0, drawdownResetHours: 0, cycleResetHours: 0,
      fillDriftSweepMs: 0, macroAccumulationSizeMult: 0, macroMarkupSizeMult: 0, macroDeclineSizeMult: 0,
    }]) {
      assert.deepEqual(validateAndSanitizeRegimeConfig(value).value, value);
    }
    assert.deepEqual(validateAndSanitizeRegimeConfig({ maxDrawdownPercent: 20, cancelRateLimitMs: -1, obsolete: {} }),
      { valid: true, errors: [], value: { maxDrawdownPercent: 20 }, droppedKeys: ['cancelRateLimitMs', 'obsolete'] });
  });

  it('accepts the example regime and all built-in preset values merged with defaults', () => {
    const example = require('../config.example.json');
    for (const exchange of Object.values(example.exchanges)) {
      if ('regime' in exchange) {
        assert.deepEqual(validateRegimeConfig({ ...REGIME_DEFAULTS, ...exchange.regime }).errors, []);
      }
    }
    for (const preset of Object.values(DEFAULT_AGGRESSIVENESS_PRESETS)) {
      assert.deepEqual(validateRegimeConfig({ ...REGIME_DEFAULTS, ...preset }).errors, []);
    }
  });

  it('preserves the positive minimums for fields with a separate zero sentinel', () => {
    for (const update of [
      { fillDriftSweepMs: 1 }, { depositedCapital: -1 }, { maxAssetExposure: -0.5 },
      { macroDeclineSizeMult: 0.05 }, { maxDrawdownPercent: 0 },
    ]) {
      assert.equal(validateRegimeConfig(update).valid, false, JSON.stringify(update));
    }
  });

  it('bounds macro thresholds to the composite score range', () => {
    for (const field of ['macroDeclineThreshold', 'macroAccumulationThreshold', 'macroMarkupThreshold']) {
      for (const value of [-101, 101]) {
        assert.equal(validateRegimeConfig({ [field]: value }).valid, false);
      }
      for (const value of [-100, 100]) {
        assert.deepEqual(validateRegimeConfig({ [field]: value }).errors, []);
      }
    }
  });

  const timerMax = 2_147_483_647;
  /** @type {Array<[string, number, number, boolean]>} */
  const boundedFields = [
    ['reconcileIntervalMs', 5_000, timerMax, true],
    ['fillDriftSweepMs', 60_000, timerMax, true],
    ['longTermUpdateIntervalMs', 60_000, timerMax, true],
    ...['staleDataMs', 'staleOrdersMs', 'maxLatencyMs', 'safeRecoveryMs', 'wsConnectGraceMs',
      'spreadPauseMs', 'depthPauseMs', 'flashCooldownMs'].map((field) => /** @type {[string, number, number, boolean]} */ ([field, 1, timerMax, true])),
    ['maxOpenOrders', 1, 1000, true],
    ['harvestScale', 0, 10, false],
    ['tpMult', 0.1, 10, false],
    ['liquidityFactorCap', 1, 10, false],
    ['cycleResetHours', 0, 720, false],
    ['entryMaxRetries', 0, 20, true],
    ['vwapPeriodHours', 1, 168, false],
    ['trendConfirmationPeriods', 1, 100, true],
    ['volContractionMult', 0.5, 3, false],
    ['ladderAutoSwitchVolMult', 1, 10, false],
    ['longTermLookbackDays', 1, 7300, true],
    ['maxRestErrors', 1, 100, true],
    ['maxRateLimits', 1, 100, true],
    ['maxSpreadBps', 1, 10_000, false],
    ['minDepthUsdc', 0, 10_000_000, false],
    ['flashMoveMult', 1, 20, false],
  ];
  for (const [field, min, max, integer] of boundedFields) {
    it(`enforces the numeric bounds for ${field}`, () => {
      const invalid = [min - 1, max + 1, -1];
      if (integer) invalid.push(min + 0.5);
      if (field === 'reconcileIntervalMs') invalid.push(0, 1);
      for (const validate of [validateRegimeConfig, validateAndSanitizeRegimeConfig]) {
        for (const value of invalid) {
          assert.equal(validate({ [field]: value }).valid, false, String(value));
        }
        for (const value of [min, max]) {
          assert.deepEqual(validate({ [field]: value }).errors, []);
        }
      }
    });
  }

  // The TP optimizer bounds meet only at 1, so equality is the only way to
  // violate that ordering while staying inside both individual bounds.
  const crossFieldCases = /** @type {const} */ ([
    ['tpMinPercent', 'tpMaxPercent', 8, 3, false],
    ['minIntervalMs', 'maxIntervalMs', 120_000, 60_000, true],
    ['tpAbsoluteMin', 'tpAbsoluteMax', 1, 1, false],
    ['sizeAbsoluteMinBase', 'sizeAbsoluteMaxBase', 100, 50, true],
    ['sizeMinCycleBuys', 'sizeMaxCycleBuys', 40, 20, true],
    ['macroDeclineThreshold', 'macroAccumulationThreshold', -20, -40, false],
    ['macroAccumulationThreshold', 'macroMarkupThreshold', 45, 40, false],
  ]);
  for (const [lower, upper, high, low, allowsEqual] of crossFieldCases) {
    it(`checks ${lower} against ${upper} in full and one-sided updates`, () => {
      const cases = [
        { lowerValue: high, upperValue: low, expectedValid: false },
        { lowerValue: high, upperValue: high, expectedValid: allowsEqual },
      ];
      for (const { lowerValue, upperValue, expectedValid } of cases) {
        const pair = { [lower]: lowerValue, [upper]: upperValue };
        const results = [
          validateRegimeConfig(pair),
          validateAndSanitizeRegimeConfig(pair),
          validateAndSanitizeRegimeConfig({ [lower]: lowerValue }, { [upper]: upperValue }),
          validateAndSanitizeRegimeConfig({ [upper]: upperValue }, { [lower]: lowerValue }),
        ];
        for (const result of results) {
          assert.equal(result.valid, expectedValid);
          if (!expectedValid) assert.ok(result.errors.some(error => error.includes(lower) && error.includes(upper)));
        }
      }
    });
  }

  it('accepts all documented enum values', () => {
    const enums = {
      aggressiveness: ['conservative', 'moderate', 'aggressive', 'maximum'],
      entryMode: ['reactive', 'ladder'],
      ladderSpacingMode: ['linear', 'sqrt', 'exponential'],
      ladderSizeMode: ['flat', 'linear', 'sqrt', 'fibonacci'],
    };
    for (const [key, values] of Object.entries(enums)) {
      for (const value of values) assert.equal(validateAndSanitizeRegimeConfig({ [key]: value }).valid, true);
    }
  });

  it('uses current cross-field partners without forwarding them', () => {
    assert.deepEqual(validateAndSanitizeRegimeConfig({ macroAccumulationThreshold: -10 }, REGIME_DEFAULTS).value,
      { macroAccumulationThreshold: -10 });
    assert.equal(validateAndSanitizeRegimeConfig({ macroAccumulationThreshold: 40 }, REGIME_DEFAULTS).valid, false);
    assert.equal(validateAndSanitizeRegimeConfig({ macroAccumulationThreshold: -10, macroMarkupThreshold: undefined }, REGIME_DEFAULTS).valid, false);
  });

  it('checks an accumulation-only update against both current macro boundaries', () => {
    const current = { ...REGIME_DEFAULTS, macroDeclineThreshold: -30, macroMarkupThreshold: 20 };
    for (const threshold of [-40, -30, 20, 25]) {
      const result = validateAndSanitizeRegimeConfig({ macroAccumulationThreshold: threshold }, current);
      assert.equal(result.valid, false, `must reject accumulation threshold ${threshold}`);
      assert.equal(result.value, undefined);
    }
    assert.deepEqual(validateAndSanitizeRegimeConfig({ macroAccumulationThreshold: -20 }, current).value,
      { macroAccumulationThreshold: -20 });
    const update = { macroDeclineThreshold: -70, macroAccumulationThreshold: -60 };
    assert.deepEqual(validateAndSanitizeRegimeConfig(update, current).value, update);
    assert.equal(current.macroDeclineThreshold, -30);
  });
});

describe('shared sizing contract (#867)', () => {
  const { validateRegimeConfig } = require('../src/config/config-validator');

  it('accepts any positive base size and caps >= 0', () => {
    for (const update of [{ baseSizeUsdc: 0.001 }, { baseSizeUsdc: 5000 }, { sizeAbsoluteMaxBase: 50000 }, { maxUsdcDeployed: 0 }, { maxUsdcDeployed: 900 }]) {
      assert.deepEqual(validateRegimeConfig(update).errors, [], JSON.stringify(update));
    }
  });

  it('rejects nonpositive, negative, nonfinite and wrong-type values', () => {
    for (const update of [
      { baseSizeUsdc: 0 }, { baseSizeUsdc: -1 }, { baseSizeUsdc: NaN }, { baseSizeUsdc: '100' },
      { maxUsdcDeployed: -1 }, { maxUsdcDeployed: NaN }, { maxUsdcDeployed: Infinity }, { maxUsdcDeployed: '900' },
    ]) {
      assert.equal(validateRegimeConfig(update).valid, false, JSON.stringify(update));
    }
  });
});

describe('recovery targets settings', () => {
  const { REGIME_DEFAULTS } = require('../src/config/config-schema');
  const { validateRegimeConfig, validateAndSanitizeRegimeConfig } = require('../src/config/config-validator');

  it('defaults to off with a 10% stranded threshold and a 1.5% step', () => {
    assert.equal(REGIME_DEFAULTS.recoveryTargetsEnabled, false);
    assert.equal(REGIME_DEFAULTS.recoveryStrandedPct, 10);
    assert.equal(REGIME_DEFAULTS.recoveryRetargetPct, 1.5);
  });

  it('rejects out-of-range thresholds and steps', () => {
    for (const bad of [{ recoveryStrandedPct: -1 }, { recoveryStrandedPct: 100 },
      { recoveryRetargetPct: 0.2 }, { recoveryRetargetPct: 11 }]) {
      assert.equal(validateRegimeConfig(bad).valid, false, JSON.stringify(bad));
    }
  });

  const NEEDS_MACRO = 'Recovery Targets needs Macro Regime: turn on Macro Regime, or turn off Recovery Targets first.';

  it('rejects turning recovery targets on without macro regime', () => {
    const result = validateRegimeConfig({ recoveryTargetsEnabled: true, macroEnabled: false });
    assert.equal(result.valid, false);
    assert.deepEqual(result.errors, [NEEDS_MACRO]);
    assert.equal(validateRegimeConfig({ recoveryTargetsEnabled: true, macroEnabled: true }).valid, true);
  });

  it('checks a one-sided update against the current config', () => {
    // Either save that breaks the rule gets the one message, which fits both.
    for (const [update, current] of [
      [{ recoveryTargetsEnabled: true }, { macroEnabled: false }],
      [{ macroEnabled: false }, { recoveryTargetsEnabled: true }],
    ]) {
      const result = validateAndSanitizeRegimeConfig(update, current);
      assert.equal(result.valid, false, JSON.stringify(update));
      assert.deepEqual(result.errors, [NEEDS_MACRO], JSON.stringify(update));
    }
    const ok = validateAndSanitizeRegimeConfig({ recoveryTargetsEnabled: true }, { macroEnabled: true });
    assert.equal(ok.valid, true);
    assert.deepEqual(ok.value, { recoveryTargetsEnabled: true });
  });

  it('reaches the operator as written: the save error copy relabels nothing in it', async () => {
    const { describeConfigSaveError } = await import('../admin/src/utils/configSaveError.mjs');
    const { errors } = validateAndSanitizeRegimeConfig({ macroEnabled: false }, { recoveryTargetsEnabled: true });
    // The body the config route sends (sendValidationErrors), as the fund config save reads it.
    assert.deepEqual(describeConfigSaveError(400, { success: false, error: errors.join('; '), errors }),
      { kind: 'rejected', message: NEEDS_MACRO });
  });
});

describe('minimum buy settings', () => {
  const { REGIME_DEFAULTS } = require('../src/config/config-schema');
  const { validateRegimeConfig, validateAndSanitizeRegimeConfig } = require('../src/config/config-validator');

  const KEYS = ['minBuyEnabled', 'minBuyUsdc', 'minBuyIntervalMs', 'dailyBuyLimitUsdc'];
  const TOO_SMALL = 'Minimum Buy Amount must be at least the Min Order Size.';

  it('ships off: $100 an hour when turned on, and no daily limit', () => {
    assert.deepEqual(KEYS.map(key => REGIME_DEFAULTS[key]), [false, 100, 3_600_000, 0]);
  });

  it('is not changed by any aggressiveness preset', async () => {
    const { PRESET_FIELDS } = await import('../shared/regime-fields.mjs');
    for (const key of KEYS) assert.equal(PRESET_FIELDS.some(f => f.key === key), false, key);
  });

  it('refuses an amount below Min Order Size, whichever setting the save changes', () => {
    for (const [update, current] of [
      [{ minBuyEnabled: true }, { minBuyUsdc: 5, minOrderSizeUsdc: 10 }],
      [{ minBuyUsdc: 5 }, { minBuyEnabled: true, minOrderSizeUsdc: 10 }],
      [{ minOrderSizeUsdc: 10 }, { minBuyEnabled: true, minBuyUsdc: 5 }],
    ]) {
      const result = validateAndSanitizeRegimeConfig(update, current);
      assert.equal(result.valid, false, JSON.stringify(update));
      assert.deepEqual(result.errors, [TOO_SMALL], JSON.stringify(update));
    }
  });

  it('accepts an amount equal to Min Order Size and returns only the requested update', () => {
    const result = validateAndSanitizeRegimeConfig({ minBuyEnabled: true }, { minBuyUsdc: 10, minOrderSizeUsdc: 10 });
    assert.equal(result.valid, true);
    assert.deepEqual(result.value, { minBuyEnabled: true });
  });

  it('ignores the amount while Minimum Buy is off', () => {
    assert.equal(validateAndSanitizeRegimeConfig({ minOrderSizeUsdc: 200 }, { minBuyEnabled: false, minBuyUsdc: 100 }).valid, true);
  });

  it('bounds the amount, the interval and the daily limit', () => {
    for (const bad of [{ minBuyUsdc: 0 }, { minBuyIntervalMs: 299_999 }, { minBuyIntervalMs: 604_800_001 }, { dailyBuyLimitUsdc: -1 }]) {
      assert.equal(validateRegimeConfig(bad).valid, false, JSON.stringify(bad));
    }
    for (const good of [{ minBuyIntervalMs: 300_000 }, { minBuyIntervalMs: 604_800_000 }, { dailyBuyLimitUsdc: 0 }]) {
      assert.deepEqual(validateRegimeConfig(good).errors, [], JSON.stringify(good));
    }
  });
});
