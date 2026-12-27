/**
 * Auto-follow (aggressivenessAutoFollow) save rules at the gateway config boundary,
 * and the retirement of baseSizeUsdc from aggressiveness presets.
 */
const { afterEach, beforeEach, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const paths = require('../src/config/paths');
const configUtils = require('../src/config/config-utils');
const { prepareConfigUpdate } = require('../src/routes/config-update');

const originalDataDir = paths.DATA_DIR;
const EX = 'coinbase';
const PAIR = 'BTC-USDC';
let tempRoot;

const presets = () => configUtils.getAggressivenessPresets();
const seed = (regime) => configUtils.updateFundConfigAsync(EX, PAIR, { productId: PAIR, regime });
const save = (rawRegime, updates = {}) => prepareConfigUpdate({ exchange: EX, pair: PAIR, updates, rawRegime });
/** A fund sitting exactly on a level, with the level label and auto-follow state. */
const onLevel = (level, extra = {}) => ({ ...presets()[level], aggressiveness: level, ...extra });

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aggressiveness-config-'));
  paths.DATA_DIR = tempRoot;
  // A complete config here keeps the reader from falling back to the operator's root config.json.
  fs.writeFileSync(path.join(tempRoot, 'config.json'), JSON.stringify({ configFormat: 2, exchanges: {}, global: {} }));
  configUtils._resetConfigCacheForTests();
});

afterEach(() => {
  paths.DATA_DIR = originalDataDir;
  configUtils._resetConfigCacheForTests();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

describe('baseSizeUsdc is no longer a preset value', () => {
  it('ignores a stored preset baseSizeUsdc on read and drops it on save', async () => {
    await configUtils.updateAggressivenessPresetsAsync({ maximum: { kFactor: 0.4, baseSizeUsdc: 75 } });
    for (const level of Object.keys(presets())) assert.equal(Object.hasOwn(presets()[level], 'baseSizeUsdc'), false, level);
    await configUtils.updateAggressivenessPresetsAsync({ maximum: { kFactor: 0.45, baseSizeUsdc: 75 } });
    assert.deepEqual(configUtils.loadConfig().global.aggressivenessPresets.maximum, { kFactor: 0.45 });
  });

  it('detects Aggressive on a fund whose base size differs from the old preset value', async () => {
    await seed(onLevel('aggressive', { baseSizeUsdc: 333 }));
    const { detectPresetLevel } = await import('../shared/regime-fields.mjs');
    assert.equal(detectPresetLevel(configUtils.getRegimeConfig(EX, PAIR), presets()), 'aggressive');
  });
});

describe('turning auto-follow off on a manual change', () => {
  it('turns auto-follow off when the level changes by hand', async () => {
    await seed(onLevel('moderate', { aggressivenessAutoFollow: true }));
    const result = save({ aggressiveness: 'aggressive' });
    assert.equal(result.valid, true);
    assert.equal(result.regimeUpdates.aggressivenessAutoFollow, false);
    assert.equal(result.engineUpdates.aggressivenessAutoFollow, false);
  });

  it('turns auto-follow off when one preset field changes by hand', async () => {
    await seed(onLevel('moderate', { aggressivenessAutoFollow: true }));
    const result = save({ kFactor: presets().moderate.kFactor + 0.2 });
    assert.equal(result.regimeUpdates.aggressivenessAutoFollow, false);
    assert.equal(result.engineUpdates.aggressivenessAutoFollow, false);
  });

  it('keeps auto-follow on when a save only echoes unchanged preset values', async () => {
    await seed(onLevel('moderate', { aggressivenessAutoFollow: true }));
    const result = save({ ...presets().moderate, aggressiveness: 'moderate' });
    assert.equal(result.valid, true);
    assert.equal(Object.hasOwn(result.regimeUpdates, 'aggressivenessAutoFollow'), false);
  });

  it('keeps auto-follow on for unrelated changes such as baseSizeUsdc', async () => {
    await seed(onLevel('moderate', { aggressivenessAutoFollow: true }));
    const result = save({ baseSizeUsdc: 120 });
    assert.equal(Object.hasOwn(result.regimeUpdates, 'aggressivenessAutoFollow'), false);
  });

  it('leaves a fund with auto-follow off untouched by a manual change', async () => {
    await seed(onLevel('moderate'));
    const result = save({ aggressiveness: 'aggressive', kFactor: 0.9 });
    assert.equal(Object.hasOwn(result.regimeUpdates, 'aggressivenessAutoFollow'), false);
  });

  it('keeps an explicit false as is and an explicit true even when the same save applies a level', async () => {
    await seed(onLevel('moderate', { aggressivenessAutoFollow: true }));
    assert.equal(save({ aggressivenessAutoFollow: false, aggressiveness: 'aggressive' }).regimeUpdates.aggressivenessAutoFollow, false);
    const level = save({ ...presets().aggressive, aggressiveness: 'aggressive', aggressivenessAutoFollow: true });
    assert.equal(level.valid, true);
    assert.equal(level.regimeUpdates.aggressivenessAutoFollow, true);
  });

  it('turns auto-follow off with a manual apply of the saved level (a paper fund followed in memory only)', async () => {
    await seed(onLevel('conservative', { aggressivenessAutoFollow: true }));
    const result = save({ ...presets().conservative, aggressiveness: 'conservative', aggressivenessAutoFollow: false });
    assert.equal(result.valid, true);
    assert.equal(result.regimeUpdates.aggressivenessAutoFollow, false);
    assert.equal(result.engineUpdates.aggressivenessAutoFollow, false);
  });
});

describe('turning auto-follow on', () => {
  it('records the detected level when auto-follow is enabled', async () => {
    // Labelled maximum, values Moderate, mergeProximityScale absent (runtime default 1).
    const { mergeProximityScale: _absent, ...moderate } = presets().moderate;
    await seed({ ...moderate, aggressiveness: 'maximum' });
    const result = save({ aggressivenessAutoFollow: true });
    assert.equal(result.valid, true);
    assert.deepEqual(result.regimeUpdates, { aggressivenessAutoFollow: true, aggressiveness: 'moderate' });
    assert.equal(result.engineUpdates.aggressiveness, 'moderate');
  });

  it('writes no level when the stored one already matches the values', async () => {
    await seed(onLevel('aggressive'));
    assert.deepEqual(save({ aggressivenessAutoFollow: true }).regimeUpdates, { aggressivenessAutoFollow: true });
  });

  it('allows applying a level and enabling auto-follow in one save', async () => {
    await seed(onLevel('moderate', { kFactor: 0.9 }));
    const result = save({ ...presets().maximum, aggressiveness: 'maximum', aggressivenessAutoFollow: true });
    assert.equal(result.valid, true);
    assert.equal(result.regimeUpdates.aggressivenessAutoFollow, true);
    assert.equal(result.regimeUpdates.aggressiveness, 'maximum');
  });

  it('refuses auto-follow on a customized fund', async () => {
    await seed(onLevel('moderate', { kFactor: 0.9 }));
    const result = save({ aggressivenessAutoFollow: true });
    assert.equal(result.valid, false);
    assert.deepEqual(result.errors, ['Apply an aggressiveness level before turning on Auto-follow.']);
  });

  it('never enables from the label alone', async () => {
    await seed(onLevel('moderate', { aggressiveness: 'maximum', kFactor: 0.9 }));
    assert.equal(save({ aggressivenessAutoFollow: true }).valid, false);
  });
});
