const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createAggressivenessAdvisory } = require('../src/regime/aggressiveness-controller');
const { detectLevelByValues } = require('../src/config/regime-preset-contract');
const { validateRegimeConfig } = require('../src/config/config-validator');
const { validateConfigUpdate } = require('../src/schema-validate');
const { NOTIFICATION_CONFIG_SCHEMA } = require('../src/config/settings/notification');
const { shouldSendEvent } = require('../src/gateway/notifier');
const { NOTIFICATION_DEFAULTS } = require('../src/config/config-utils');

const sample = (now, overrides = {}) => ({ now, current: 'moderate', suggested: 'aggressive', ready: true, hours: 1, maxGapMs: 3600000, ...overrides });
describe('sustained advisory', () => {
  it('waits the configured period, fires once and never mutates sizing', () => {
    const tracker = createAggressivenessAdvisory();
    const input = sample(0);
    assert.equal(tracker.observe(input), null);
    assert.equal(tracker.observe(sample(3599999)), null);
    const alert = tracker.observe(sample(3600000));
    assert.equal(alert.first, true);
    assert.equal(alert.since, 0);
    assert.equal(tracker.observe(sample(3600001)).first, false);
    assert.deepEqual(input, sample(0));
  });
  it('restarts dwell on flapping and current level changes', () => {
    const tracker = createAggressivenessAdvisory();
    tracker.observe(sample(0));
    tracker.observe(sample(2000000, { suggested: 'maximum' }));
    assert.equal(tracker.observe(sample(3600000)), null);
    assert.equal(tracker.observe(sample(7200000)).first, true);
    assert.equal(tracker.observe(sample(7200001, { current: 'conservative' })), null);
  });
  it('resets for equal, custom, unavailable, disabled data and observation gaps', () => {
    for (const overrides of [{ suggested: 'moderate' }, { current: null }, { ready: false }]) {
      const tracker = createAggressivenessAdvisory();
      tracker.observe(sample(0));
      assert.equal(tracker.observe(sample(2000000, overrides)), null);
      assert.equal(tracker.observe(sample(3600000)), null);
    }
    const tracker = createAggressivenessAdvisory();
    tracker.observe(sample(0));
    assert.equal(tracker.observe(sample(3600001)), null);
    tracker.reset();
    assert.equal(tracker.observe(sample(7200000)), null);
  });
  it('detects effective custom sizing rather than trusting the saved level', () => {
    const presets = { conservative: { size: 1 }, moderate: { size: 2 }, aggressive: { size: 3 }, maximum: { size: 4 } };
    assert.equal(detectLevelByValues({ aggressiveness: 'moderate', size: 3 }, presets), 'aggressive');
    assert.equal(detectLevelByValues({ aggressiveness: 'moderate', size: 2.5 }, presets), null);
  });
  it('reads an absent Merge Proximity Scale as 1 when detecting by values', () => {
    const { DEFAULT_AGGRESSIVENESS_PRESETS } = require('../src/config/regime-preset-contract');
    const { mergeProximityScale, ...moderate } = DEFAULT_AGGRESSIVENESS_PRESETS.moderate;
    assert.equal(mergeProximityScale, 1);
    assert.equal(detectLevelByValues({ ...moderate, aggressiveness: 'maximum' }, DEFAULT_AGGRESSIVENESS_PRESETS), 'moderate');
  });
  it('validates waiting hours and the opt-in event', () => {
    for (const value of [-1, 0, 721, NaN, Infinity, '6']) {
      assert.equal(validateRegimeConfig({ aggressivenessSuggestionHours: value }).valid, false);
    }
    assert.equal(validateRegimeConfig({ aggressivenessSuggestionHours: 0.5 }).valid, true);
    assert.deepEqual(validateConfigUpdate(NOTIFICATION_CONFIG_SCHEMA, { events: { aggressiveness_suggestion: true } }, { unknown: 'error' }).errors, []);
  });
  it('requires explicit Telegram opt-in and respects quiet hours', () => {
    const config = { ...NOTIFICATION_DEFAULTS, enabled: true, telegram: { botToken: 'test', chatId: 'test' }, events: {} };
    assert.equal(shouldSendEvent(config, 'aggressiveness_suggestion'), false);
    config.events.aggressiveness_suggestion = true;
    assert.equal(shouldSendEvent(config, 'aggressiveness_suggestion'), true);
    config.quietHours = { enabled: true, start: 0, end: 23 };
    assert.equal(shouldSendEvent(config, 'aggressiveness_suggestion', new Date(2026, 0, 1, 12)), false);
  });
});

// The controller's own advisory wiring (suppressed while following, one event
// per sustained divergence) is covered in tests/aggressiveness-controller.test.js.
