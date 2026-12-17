// @ts-check
/**
 * Aggressiveness controller: the recommended level from the long-term trend and
 * cash used, auto-follow (Auto-follow Recommendation), the advisory and the
 * sizing getters. The last block drives a real engine and config file to check
 * ordering against a manual save and against stop().
 */
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');

const {
  createAggressivenessController, createAggressivenessAdvisory,
} = require('../src/regime/aggressiveness-controller');
const { DEFAULT_AGGRESSIVENESS_PRESETS, PRESET_KEYS } = require('../src/config/regime-preset-contract');
const { pacedMultiplier } = require('../src/regime/cash-pacing');
const { deferred } = require('./helpers/deferred');

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 17, 12);
const LAST_CLOSE = Math.floor(NOW / DAY) * DAY - DAY;

/** Completed daily candles ending yesterday (or `endDaysAgo` days ago). */
const series = (/** @type {number[]} */ closes, endDaysAgo = 1) => {
  const last = Math.floor(NOW / DAY) * DAY - endDaysAgo * DAY;
  return closes.map((close, i) => ({ timestamp: last - (closes.length - 1 - i) * DAY, close }));
};
const range = (/** @type {number} */ n, /** @type {(i: number) => number} */ f) => Array.from({ length: n }, (_, i) => f(i));

// Shapes checked against computeTrendLevel: see the 'candle fixtures' test.
const CANDLES = {
  // 3 votes and bullish on every timeframe: Maximum.
  rising: series(range(240, i => 100 + i)),
  // 3 votes, close below SMA20: Aggressive.
  aggressive: series([...range(238, i => 100 + i), 320, 315]),
  // Close just under SMA200, SMA50 above and SMA200 rising: Moderate (2 votes).
  moderate: series([...range(235, i => 100 + i), ...range(5, () => 230)]),
  // Price 28% under SMA200: Conservative.
  falling: series(range(240, i => 1000 - 2 * i)),
  // No votes, 7% under SMA200: Conservative.
  shallowDown: series([...range(200, () => 100), ...range(40, i => 100 - i * 0.2)]),
  // A long fall, then one close back above SMA200: Moderate target, Conservative held.
  climbing: series([...range(200, () => 100), ...range(40, i => 100 - i * 0.2), 101]),
  stale: series(range(240, i => 100 + i), 5),
  short: series(range(100, i => 100 + i)),
};

/** @returns {Record<string, Record<string, number>>} */
const presets = () => structuredClone(DEFAULT_AGGRESSIVENESS_PRESETS);

/**
 * @param {{config?: Record<string, any>, saved?: Record<string, any>, candles?: {timestamp: number, close: number}[],
 *   isDryRun?: boolean, spendable?: number|null, allocated?: number, holds?: number,
 *   presets?: Record<string, Record<string, number>>}} [options]
 */
const setup = (options = {}) => {
  /** @type {Record<string, any>} */
  const config = {
    macroEnabled: true, longTermBiasEnabled: true, aggressivenessAutoFollow: true, autoAggressivenessEnabled: false,
    maxUsdcDeployed: 1000, baseSizeUsdc: 50, aggressivenessSuggestionHours: 6, macroUpdateIntervalMs: 300_000,
    ...DEFAULT_AGGRESSIVENESS_PRESETS.moderate, aggressiveness: 'moderate',
    ...options.config,
  };
  const state = {
    candles: options.candles ?? CANDLES.moderate,
    presets: options.presets ?? presets(),
    spendable: /** @type {number|null|Promise<number|null>} */ (options.spendable === undefined ? 1000 : options.spendable),
    allocated: options.allocated ?? 0,
    holds: options.holds ?? 0,
    running: true,
    now: NOW,
    /** @type {Record<string, any>|null} */ saved: options.saved ?? null,
    /** @type {Error|null} */ saveError: null,
    saveResult: true,
    readSpendableCalls: 0,
  };
  /** @type {Record<string, any>[]} */
  const saves = [];
  /** @type {{type: string, message: string, data: Record<string, any>}[]} */
  const events = [];
  const logs = { info: /** @type {string[]} */ ([]), warn: /** @type {string[]} */ ([]) };
  const macro = { getDailyCandles: () => state.candles };
  const controller = createAggressivenessController({
    exchange: 'coinbase',
    pair: 'BTC-USDC',
    isDryRun: options.isDryRun === true,
    config,
    logger: { info: (msg) => logs.info.push(msg), warn: (msg) => logs.warn.push(msg) },
    fundEventData: { pair: 'BTC-USDC' },
    getPresets: () => state.presets,
    getMacroRegime: () => (config.macroEnabled ? macro : null),
    getAllocatedCapital: () => state.allocated,
    getRestingHolds: () => state.holds,
    readSpendable: async () => {
      state.readSpendableCalls += 1;
      return state.spendable;
    },
    readSavedConfig: () => state.saved ?? { ...config },
    saveConfig: (updates) => {
      if (state.saveError) throw state.saveError;
      saves.push({ ...updates });
      return state.saveResult;
    },
    emitTradeEvent: (type, _exchange, message, data) => events.push({ type, message, data }),
    now: () => state.now,
    isRunning: () => state.running,
  });
  return { controller, config, state, saves, events, logs };
};

const changed = (/** @type {{type: string, message: string, data: Record<string, any>}[]} */ events) => (
  events.filter(e => e.type === 'aggressiveness_changed'));

describe('recommended level', () => {
  it('candle fixtures produce the intended trend targets', () => {
    const { computeTrendLevel } = require('../src/regime/trend-level');
    const read = (/** @type {keyof typeof CANDLES} */ key) => {
      const r = computeTrendLevel(CANDLES[key], NOW);
      return [r.level, r.target];
    };
    assert.deepEqual(read('rising'), ['maximum', 'maximum']);
    assert.deepEqual(read('aggressive'), ['aggressive', 'aggressive']);
    assert.deepEqual(read('moderate'), ['moderate', 'moderate']);
    assert.deepEqual(read('falling'), ['conservative', 'conservative']);
    assert.deepEqual(read('shallowDown'), ['conservative', 'conservative']);
    assert.deepEqual(read('climbing'), ['conservative', 'moderate']);
    assert.equal(computeTrendLevel(CANDLES.stale, NOW).ready, false);
    assert.equal(computeTrendLevel(CANDLES.short, NOW).ready, false);
  });

  it('lowers the trend level by the cash gate outside an uptrend', async () => {
    const { controller } = setup({ config: { aggressivenessAutoFollow: false }, allocated: 820 });
    await controller.refresh(true);
    const { recommendation, used } = controller.getStatus();
    assert.equal(used, 0.82);
    assert.equal(recommendation?.trendLevel, 'moderate');
    assert.equal(recommendation?.target, 'moderate');
    assert.equal(recommendation?.level, 'conservative');
    assert.equal(recommendation?.cashLowered, true);
    assert.equal(recommendation?.reason,
      'Conservative: 2 of 3 long-term trend signals are up, lowered one level because 82% of cash is used');
    assert.deepEqual(recommendation?.votes, { priceAbove200: false, sma50Above200: true, sma200Rising: true });
    assert.equal(recommendation?.asOf, LAST_CLOSE);
    assert.ok(Math.abs((recommendation?.distancePct ?? 0) + 2.88) < 0.01);
    assert.ok((recommendation?.sma50 ?? 0) > (recommendation?.sma200 ?? Infinity));
  });

  it('keeps Maximum recommended in a full uptrend with 99% of cash used', async () => {
    const { controller } = setup({ config: { aggressivenessAutoFollow: false }, candles: CANDLES.rising, allocated: 990 });
    await controller.refresh(true);
    const { recommendation } = controller.getStatus();
    assert.equal(recommendation?.level, 'maximum');
    assert.equal(recommendation?.cashLowered, false);
    assert.equal(recommendation?.reason, 'Maximum: the trend is up on every timeframe');
    assert.equal(controller.isUptrend(), true);
    assert.equal(controller.isDowntrend(), false);
  });

  it('words each level and the climb as specified', async () => {
    const reasonFor = async (/** @type {keyof typeof CANDLES} */ key) => {
      const { controller } = setup({ config: { aggressivenessAutoFollow: false }, candles: CANDLES[key] });
      await controller.refresh(true);
      return controller.getStatus().recommendation?.reason;
    };
    assert.equal(await reasonFor('falling'), 'Conservative: price is 28% below its 200-day average');
    assert.equal(await reasonFor('shallowDown'), 'Conservative: the long-term trend is down');
    assert.equal(await reasonFor('moderate'), 'Moderate: 2 of 3 long-term trend signals are up');
    assert.equal(await reasonFor('aggressive'), 'Aggressive: the long-term trend is up');
    assert.equal(await reasonFor('climbing'),
      'Conservative: 1 of 3 long-term trend signals are up (waiting for the trend to hold)');
  });

  it('releases the cash gate only below 65% used', async () => {
    const { controller, state } = setup({ config: { aggressivenessAutoFollow: false }, allocated: 750 });
    await controller.refresh(true);
    assert.equal(controller.getStatus().recommendation?.level, 'conservative');
    state.allocated = 700;
    await controller.refresh(true);
    assert.equal(controller.getStatus().recommendation?.level, 'conservative', 'held between 65% and 75%');
    state.allocated = 640;
    await controller.refresh(true);
    assert.equal(controller.getStatus().recommendation?.level, 'moderate');
  });

  describe('after a restart', () => {
    // A fund held one level below the trend by the cash gate, at 70% used:
    // between 65% and 75%, where the gate keeps the state it had before.
    const held = { ...DEFAULT_AGGRESSIVENESS_PRESETS.conservative, aggressiveness: 'conservative' };
    const levelAfter = async (/** @type {Parameters<typeof setup>[0]} */ options) => {
      const fund = setup(options);
      await fund.controller.refresh(true);
      return fund;
    };

    it('keeps a fund held one level down by low cash there, through Auto-follow', async () => {
      const fund = await levelAfter({ config: held, allocated: 700 });
      const { recommendation } = fund.controller.getStatus();
      assert.equal(recommendation?.trendLevel, 'moderate');
      assert.equal(recommendation?.level, 'conservative');
      assert.equal(recommendation?.cashLowered, true);
      assert.deepEqual(fund.saves, []);
      assert.equal(fund.config.aggressiveness, 'conservative');
      // It still releases below 65%.
      fund.state.allocated = 640;
      await fund.controller.refresh(true);
      assert.equal(fund.config.aggressiveness, 'moderate');
    });

    it('starts released in an uptrend, outside 65% to 75%, or at any other level', async () => {
      // Aggressive trend: Moderate is one level below it.
      const moderate = { ...DEFAULT_AGGRESSIVENESS_PRESETS.moderate, aggressiveness: 'moderate' };
      const up = await levelAfter({ config: moderate, allocated: 700, candles: CANDLES.aggressive });
      assert.equal(up.config.aggressiveness, 'aggressive');
      const low = await levelAfter({ config: held, allocated: 640 });
      assert.equal(low.config.aggressiveness, 'moderate');
      const same = await levelAfter({ config: { aggressivenessAutoFollow: false }, allocated: 700 });
      assert.equal(same.controller.getStatus().recommendation?.level, 'moderate');
      // Two levels below the trend.
      const far = await levelAfter({
        config: { ...held, aggressivenessAutoFollow: false }, allocated: 700, candles: CANDLES.aggressive,
      });
      assert.equal(far.controller.getStatus().recommendation?.level, 'aggressive');
    });

    it('decides on the first wallet reading after the start only', async () => {
      // A failed first read: the first reading that arrives decides.
      const late = await levelAfter({ config: held, allocated: 700, spendable: null });
      assert.equal(late.config.aggressiveness, 'conservative');
      late.state.spendable = 1000;
      await late.controller.refresh(true);
      assert.equal(late.config.aggressiveness, 'conservative');
      assert.equal(late.controller.getStatus().recommendation?.cashLowered, true);

      // Released by the first reading; a later outage does not start it again.
      const advisory = { ...held, aggressivenessAutoFollow: false };
      const fund = await levelAfter({ config: advisory, allocated: 600 });
      assert.equal(fund.controller.getStatus().recommendation?.level, 'moderate');
      fund.state.spendable = null;
      await fund.controller.refresh(true);
      fund.state.spendable = 1000;
      fund.state.allocated = 700;
      await fund.controller.refresh(true);
      assert.equal(fund.controller.getStatus().recommendation?.level, 'moderate');
    });
  });

  it('uses the cap alone when the wallet read fails', async () => {
    const { controller, state } = setup({ config: { aggressivenessAutoFollow: false }, allocated: 200, spendable: 100 });
    await controller.refresh(true);
    assert.equal(controller.getUsed(), 0.9, 'a wallet of $100 against a $1,000 cap is 90% used');
    state.spendable = null;
    await controller.refresh(true);
    assert.equal(controller.getUsed(), 0.2, 'a failed read clears the cached wallet, leaving the cap');
    controller.noteSpendable(100);
    assert.equal(controller.getUsed(), 0.9);
    state.spendable = Promise.reject(new Error('exchange down'));
    await controller.refresh(true);
    assert.equal(controller.getUsed(), 0.2, 'a rejected read counts as failed');
    controller.noteSpendable(100);
    controller.noteSpendable(NaN);
    assert.equal(controller.getUsed(), 0.2, 'a non-finite entry reading clears it too');
  });

  it('adds resting buy holds back to the wallet balance', async () => {
    const { controller } = setup({ config: { aggressivenessAutoFollow: false }, allocated: 200, spendable: 100, holds: 300 });
    await controller.refresh(true);
    assert.equal(controller.getUsed(), 0.6);
  });

  it('holds the level when the trend is short or stale, or the macro update failed', async () => {
    for (const [candles, ok] of [[CANDLES.short, true], [CANDLES.stale, true], [CANDLES.rising, false]]) {
      const { controller, config, saves, events } = setup({ candles: /** @type {any} */ (candles) });
      const before = { ...config };
      await controller.refresh(/** @type {boolean} */ (ok));
      const { recommendation } = controller.getStatus();
      assert.equal(recommendation?.level, null);
      assert.equal(typeof recommendation?.reason, 'string');
      // A failed macro (hourly) update does not discard the daily trend the sizing getters use.
      assert.equal(controller.isUptrend(), ok === false);
      assert.deepEqual(saves, []);
      assert.deepEqual(events, []);
      assert.deepEqual(config, before);
    }
  });

  it('keeps sizing from the daily trend when the macro update fails', async () => {
    const { controller } = setup({
      config: { aggressivenessAutoFollow: false, autoAggressivenessEnabled: true, ...DEFAULT_AGGRESSIVENESS_PRESETS.conservative },
      candles: CANDLES.rising, allocated: 900,
    });
    await controller.refresh(true);
    await controller.refresh(false);
    assert.equal(controller.getStatus().recommendation?.level, null);
    assert.equal(controller.isUptrend(), true);
    assert.equal(controller.getPaceMultiplier(), 1);
    assert.equal(controller.getLadderShare(), 1);
  });

  it('does not step the cash gate on a refresh without a wallet reading', async () => {
    const { controller, state } = setup({ config: { aggressivenessAutoFollow: false }, spendable: 100 });
    await controller.refresh(true);
    assert.equal(controller.getStatus().recommendation?.level, 'conservative');
    state.spendable = null;
    await controller.refresh(true);
    const { recommendation, used } = controller.getStatus();
    assert.equal(used, 0, 'shown and sized with the cap alone');
    assert.equal(recommendation?.level, 'conservative', 'the gate keeps its last state');
    assert.equal(recommendation?.cashLowered, true);
    assert.equal(recommendation?.reason,
      'Conservative: 2 of 3 long-term trend signals are up, lowered one level because most cash was used at the last wallet check');
    state.spendable = 1000;
    await controller.refresh(true);
    assert.equal(controller.getStatus().recommendation?.level, 'moderate', 'a real reading releases it');
  });

  it('does not raise a following fund without a wallet reading unless the trend is up', async () => {
    const conservative = { ...DEFAULT_AGGRESSIVENESS_PRESETS.conservative, aggressiveness: 'conservative' };
    // First refresh after a restart: no gate state, no wallet.
    const held = setup({ config: conservative, spendable: null });
    await held.controller.refresh(true);
    assert.equal(held.controller.getStatus().recommendation?.level, 'moderate');
    assert.deepEqual(held.saves, []);
    assert.equal(held.config.aggressiveness, 'conservative');
    assert.equal(held.controller.getStatus().recommendation?.reason,
      'Moderate: 2 of 3 long-term trend signals are up (waiting for a wallet balance)');
    held.state.spendable = 1000;
    await held.controller.refresh(true);
    assert.equal(held.config.aggressiveness, 'moderate', 'raised once the wallet is read');
    assert.equal(held.controller.getStatus().recommendation?.reason, 'Moderate: 2 of 3 long-term trend signals are up');

    const up = setup({ config: conservative, spendable: null, candles: CANDLES.rising });
    await up.controller.refresh(true);
    assert.equal(up.config.aggressiveness, 'maximum', 'an uptrend may raise without a reading');

    const down = setup({
      config: { ...DEFAULT_AGGRESSIVENESS_PRESETS.maximum, aggressiveness: 'maximum' }, spendable: null, candles: CANDLES.falling,
    });
    await down.controller.refresh(true);
    assert.equal(down.config.aggressiveness, 'conservative', 'lowering is always allowed');
  });

  it('without a wallet reading, holds a raise at the level the values match when the label is not a level', async () => {
    const fund = setup({ config: { ...DEFAULT_AGGRESSIVENESS_PRESETS.conservative, aggressiveness: 'custom' }, spendable: null });
    await fund.controller.refresh(true);
    assert.equal(fund.config.kFactor, DEFAULT_AGGRESSIVENESS_PRESETS.conservative.kFactor);
    assert.deepEqual(fund.saves, [{ aggressiveness: 'conservative' }]);
    assert.match(String(fund.controller.getStatus().recommendation?.reason), /^Moderate: .* \(waiting for a wallet balance\)$/);
    // The change names the level it set, not the one it is waiting to raise to.
    assert.deepEqual(changed(fund.events).map(e => e.data.reason), [
      'Kept Conservative, the level its values match, until a wallet balance is read (recommended Moderate: 2 of 3 long-term trend signals are up)',
    ]);
  });

  it('is inactive with a reason when macro or long-term bias is off', async () => {
    /** @type {[Record<string, boolean>, string][]} */
    const cases = [[{ macroEnabled: false }, 'Macro Regime is off'], [{ longTermBiasEnabled: false }, 'Long-Term Bias is off']];
    for (const [off, reason] of cases) {
      const { controller, config, saves, state } = setup({
        config: { ...off, autoAggressivenessEnabled: true }, candles: CANDLES.rising,
      });
      const before = { ...config };
      await controller.refresh(true);
      const status = controller.getStatus();
      assert.equal(status.active, false);
      assert.equal(status.inactiveReason, reason);
      assert.equal(status.recommendation, null);
      assert.equal(controller.isPacing(), false);
      assert.equal(controller.getPaceMultiplier(), 1);
      assert.equal(controller.getLadderShare(), 1);
      assert.deepEqual(saves, []);
      assert.deepEqual(config, before);
      assert.equal(state.readSpendableCalls, 0);
    }
  });
});

describe('auto-follow', () => {
  it('applies only PRESET_KEYS and aggressiveness, in memory and on disk', async () => {
    const stored = presets();
    // An old stored preset may still carry a base size; it must never be applied.
    /** @type {Record<string, any>} */ (stored.maximum).baseSizeUsdc = 250;
    const { controller, config, saves } = setup({ candles: CANDLES.rising, presets: stored });
    const before = { ...config };
    await controller.refresh(true);
    assert.equal(saves.length, 1);
    const [written] = saves;
    assert.equal(written.aggressiveness, 'maximum');
    for (const key of Object.keys(written)) {
      assert.ok(key === 'aggressiveness' || /** @type {string[]} */ (PRESET_KEYS).includes(key), `unexpected key ${key}`);
      assert.notEqual(written[key], before[key], `${key} was written without changing`);
    }
    for (const key of PRESET_KEYS) assert.equal(config[key], DEFAULT_AGGRESSIVENESS_PRESETS.maximum[key], key);
    assert.equal(config.aggressiveness, 'maximum');
    assert.equal(config.baseSizeUsdc, 50);
    assert.equal(Object.hasOwn(written, 'baseSizeUsdc'), false);
    assert.equal(controller.getLevel(), 'maximum');
  });

  it('writes nothing and logs nothing when the fund is already on the recommended level', async () => {
    const { controller, saves, events, logs } = setup({ config: { mergeProximityScale: undefined } });
    await controller.refresh(true);
    assert.equal(controller.getStatus().recommendation?.level, 'moderate');
    assert.deepEqual(saves, []);
    assert.deepEqual(events, []);
    assert.deepEqual(logs, { info: [], warn: [] });
  });

  it('does nothing when auto-follow is off', async () => {
    const { controller, config, saves, events } = setup({ config: { aggressivenessAutoFollow: false }, candles: CANDLES.rising });
    const before = { ...config };
    await controller.refresh(true);
    assert.equal(controller.getStatus().recommendation?.level, 'maximum');
    assert.deepEqual(saves, []);
    assert.deepEqual(changed(events), []);
    assert.deepEqual(config, before);
  });

  it('changes memory only in dry-run', async () => {
    const { controller, config, saves, events } = setup({ candles: CANDLES.rising, isDryRun: true });
    await controller.refresh(true);
    assert.deepEqual(saves, []);
    assert.equal(config.aggressiveness, 'maximum');
    assert.equal(config.kFactor, DEFAULT_AGGRESSIVENESS_PRESETS.maximum.kFactor);
    assert.equal(changed(events).length, 1);
  });

  it('skips when the saved config already has auto-follow off', async () => {
    const { controller, config, saves, events, state } = setup({ candles: CANDLES.rising });
    state.saved = { ...config, aggressivenessAutoFollow: false };
    const before = { ...config };
    await controller.refresh(true);
    assert.deepEqual(saves, []);
    assert.deepEqual(events, []);
    assert.deepEqual(config, before);
  });

  it('leaves memory unchanged when the save finds auto-follow already off on disk', async () => {
    const { controller, config, saves, events, state } = setup({ candles: CANDLES.rising });
    state.saveResult = false;
    const before = { ...config };
    await controller.refresh(true);
    assert.equal(saves.length, 1);
    assert.deepEqual(events, []);
    assert.deepEqual(config, before);
  });

  it('reapplies the level after the global preset is edited', async () => {
    const edited = presets();
    edited.moderate.kFactor = DEFAULT_AGGRESSIVENESS_PRESETS.moderate.kFactor + 0.05;
    const { controller, config, saves, events } = setup({ presets: edited });
    assert.equal(controller.getLevel(), 'moderate', 'a following fund is on its stored level');
    await controller.refresh(true);
    assert.deepEqual(saves, [{ kFactor: edited.moderate.kFactor }]);
    assert.equal(config.kFactor, edited.moderate.kFactor);
    assert.equal(changed(events).length, 1);
    assert.equal(changed(events)[0].data.from, 'moderate');
    assert.equal(changed(events)[0].data.to, 'moderate');
    assert.equal(controller.getStatus().appliedAt, NOW, 'a same-level reapply is signalled too');
  });

  it('reapplies an edited preset while the recommendation is unavailable', async () => {
    const edited = presets();
    edited.moderate.kFactor = DEFAULT_AGGRESSIVENESS_PRESETS.moderate.kFactor + 0.05;
    const { controller, saves } = setup({ presets: edited, candles: CANDLES.short });
    await controller.refresh(true);
    assert.deepEqual(saves, [{ kFactor: edited.moderate.kFactor }]);
  });

  it('rejects preset values that fail validation', async () => {
    const broken = presets();
    broken.maximum.minIntervalMs = broken.maximum.maxIntervalMs + 1;
    const { controller, config, saves, logs } = setup({ candles: CANDLES.rising, presets: broken });
    const before = { ...config };
    await controller.refresh(true);
    assert.deepEqual(saves, []);
    assert.deepEqual(config, before);
    assert.equal(logs.warn.length, 1);
  });

  it('leaves memory unchanged and logs when the config write fails', async () => {
    const { controller, config, events, logs, state } = setup({ candles: CANDLES.rising });
    state.saveError = new Error('disk full');
    const before = { ...config };
    await controller.refresh(true);
    assert.deepEqual(config, before);
    assert.deepEqual(changed(events), []);
    assert.equal(logs.warn.length, 1);
    assert.match(logs.warn[0], /disk full/);
  });

  it('reports the current auto-follow failure until a follow succeeds or has nothing to do', async () => {
    const { controller, state } = setup({ candles: CANDLES.rising });
    assert.equal(controller.getStatus().lastError, null);
    state.saveError = new Error('disk full');
    await controller.refresh(true);
    assert.match(String(controller.getStatus().lastError), /disk full/);
    state.saveError = null;
    await controller.refresh(true);
    assert.equal(controller.getStatus().lastError, null, 'cleared by a successful follow');

    const broken = presets();
    broken.maximum.minIntervalMs = broken.maximum.maxIntervalMs + 1;
    const invalid = setup({ candles: CANDLES.rising, presets: broken });
    await invalid.controller.refresh(true);
    assert.match(String(invalid.controller.getStatus().lastError), /minIntervalMs/);
    invalid.state.candles = CANDLES.moderate;
    await invalid.controller.refresh(true);
    assert.equal(invalid.controller.getStatus().lastError, null, 'cleared by a follow with nothing to do');
  });

  it('clears the auto-follow failure while inactive or with no level to apply', async () => {
    const inactive = setup({ candles: CANDLES.rising });
    inactive.state.saveError = new Error('disk full');
    await inactive.controller.refresh(true);
    assert.match(String(inactive.controller.getStatus().lastError), /disk full/);
    inactive.config.macroEnabled = false;
    await inactive.controller.refresh(true);
    assert.equal(inactive.controller.getStatus().lastError, null);

    const none = setup({ candles: CANDLES.rising });
    none.state.saveError = new Error('disk full');
    await none.controller.refresh(true);
    assert.match(String(none.controller.getStatus().lastError), /disk full/);
    // Customized values and no recommendation: nothing to apply.
    Object.assign(none.config, { kFactor: 0.123, aggressiveness: 'custom' });
    none.state.candles = CANDLES.short;
    await none.controller.refresh(true);
    assert.equal(none.controller.getStatus().lastError, null);
  });

  it('emits aggressiveness_changed once per change with from, to and reason', async () => {
    const { controller, events, logs, saves, state } = setup({ candles: CANDLES.rising });
    await controller.refresh(true);
    await controller.refresh(true);
    assert.equal(saves.length, 1);
    assert.equal(changed(events).length, 1);
    assert.deepEqual(changed(events)[0].data, {
      pair: 'BTC-USDC', from: 'moderate', to: 'maximum', reason: 'Maximum: the trend is up on every timeframe',
    });
    assert.equal(logs.info.length, 1);
    assert.match(logs.info[0], /moderate → maximum/);
    state.candles = CANDLES.falling;
    await controller.refresh(true);
    assert.equal(changed(events).length, 2);
    assert.equal(changed(events)[1].data.to, 'conservative');
  });

  it('does nothing once the engine has stopped, even mid-refresh', async () => {
    const { controller, config, saves, events, state } = setup({ candles: CANDLES.rising });
    const wallet = deferred();
    state.spendable = wallet.promise;
    const before = { ...config };
    const refreshing = controller.refresh(true);
    await new Promise(resolve => setImmediate(resolve));
    state.running = false;
    wallet.resolve(1000);
    await refreshing;
    assert.deepEqual(saves, []);
    assert.deepEqual(events, []);
    assert.deepEqual(config, before);
    await controller.refresh(true);
    assert.deepEqual(saves, []);
  });

  it('never runs two refreshes at once', async () => {
    const { controller, state, saves } = setup({ candles: CANDLES.rising });
    const wallet = deferred();
    state.spendable = wallet.promise;
    const first = controller.refresh(true);
    const second = controller.refresh(true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(state.readSpendableCalls, 1);
    state.spendable = 1000;
    wallet.resolve(1000);
    await Promise.all([first, second]);
    assert.equal(state.readSpendableCalls, 2, 'the queued refresh runs after the first');
    assert.equal(saves.length, 1);
  });
});

describe('advisory', () => {
  it('suppresses the advisory while auto-follow is on', async () => {
    const follow = setup({ config: { aggressivenessSuggestionHours: 0.01 }, candles: CANDLES.rising, isDryRun: true });
    follow.state.saved = { ...follow.config, aggressivenessAutoFollow: false };
    for (let i = 0; i < 3; i++) {
      await follow.controller.refresh(true);
      follow.state.now += 60_000;
    }
    assert.equal(follow.controller.getStatus().advisory, null);
    assert.deepEqual(follow.events.filter(e => e.type === 'aggressiveness_suggestion'), []);

    const manual = setup({ config: { aggressivenessAutoFollow: false, aggressivenessSuggestionHours: 0.01 }, candles: CANDLES.rising });
    await manual.controller.refresh(true);
    assert.equal(manual.controller.getStatus().advisory, null);
    manual.state.now += 60_000;
    await manual.controller.refresh(true);
    const advisory = manual.controller.getStatus().advisory;
    assert.equal(advisory?.currentLevel, 'moderate');
    assert.equal(advisory?.suggestedLevel, 'maximum');
    const suggestions = manual.events.filter(e => e.type === 'aggressiveness_suggestion');
    assert.equal(suggestions.length, 1);
    assert.equal(suggestions[0].data.pair, 'BTC-USDC');
    assert.match(suggestions[0].message, /Apply manually to switch presets\.$/);
    manual.state.now += 60_000;
    await manual.controller.refresh(true);
    assert.equal(manual.events.filter(e => e.type === 'aggressiveness_suggestion').length, 1);
    manual.controller.onConfigUpdated();
    assert.equal(manual.controller.getStatus().advisory, null, 'a saved change starts a new observation period');
  });

  it('keeps the sustained-divergence rules', () => {
    const sample = (/** @type {number} */ now, overrides = {}) => ({
      now, current: 'moderate', suggested: 'aggressive', ready: true, hours: 1, maxGapMs: 3600000, ...overrides,
    });
    const tracker = createAggressivenessAdvisory();
    assert.equal(tracker.observe(sample(0)), null);
    assert.equal(tracker.observe(sample(3599999)), null);
    assert.equal(tracker.observe(sample(3600000))?.first, true);
    assert.equal(tracker.observe(sample(3600001))?.first, false);
  });
});

describe('sizing getters', () => {
  it('report the cached level: stored label while following, values otherwise', async () => {
    const following = setup({ config: { kFactor: 0.123 } });
    assert.equal(following.controller.getLevel(), 'moderate');
    const manual = setup({ config: { aggressivenessAutoFollow: false, aggressiveness: 'maximum' } });
    assert.equal(manual.controller.getLevel(), 'moderate', 'detected from values, not the stored label');
    const custom = setup({ config: { aggressivenessAutoFollow: false, kFactor: 0.123 } });
    assert.equal(custom.controller.getLevel(), null);
    const absentScale = setup({ config: { aggressivenessAutoFollow: false, mergeProximityScale: undefined } });
    assert.equal(absentScale.controller.getLevel(), 'moderate', 'an absent Merge Proximity Scale reads as 1');
    Object.assign(custom.config, DEFAULT_AGGRESSIVENESS_PRESETS.conservative);
    assert.equal(custom.controller.getLevel(), null, 'cached until the config update is announced');
    custom.controller.onConfigUpdated();
    assert.equal(custom.controller.getLevel(), 'conservative');
  });

  it('pace only while Cash Pacing is on and the trend is not up', async () => {
    const off = setup({ config: { aggressivenessAutoFollow: false }, candles: CANDLES.falling, allocated: 500 });
    await off.controller.refresh(true);
    assert.equal(off.controller.isPacing(), false);
    assert.equal(off.controller.getPaceMultiplier(), 1);
    assert.equal(off.controller.getLadderShare(), 1);

    const down = setup({
      config: { aggressivenessAutoFollow: false, autoAggressivenessEnabled: true, ...DEFAULT_AGGRESSIVENESS_PRESETS.conservative },
      candles: CANDLES.falling, allocated: 500,
    });
    await down.controller.refresh(true);
    assert.equal(down.controller.isPacing(), true);
    assert.equal(down.controller.isDowntrend(), true);
    assert.equal(down.controller.getLevel(), 'conservative');
    assert.equal(down.controller.getPaceMultiplier(), pacedMultiplier('conservative', 0.5));
    assert.equal(down.controller.getLadderShare(), 0.25);
    const { pacing } = down.controller.getStatus();
    assert.deepEqual(pacing, { enabled: true, multiplier: pacedMultiplier('conservative', 0.5), ladderShare: 0.25 });

    const up = setup({
      config: { aggressivenessAutoFollow: false, autoAggressivenessEnabled: true, ...DEFAULT_AGGRESSIVENESS_PRESETS.conservative },
      candles: CANDLES.rising, allocated: 950,
    });
    await up.controller.refresh(true);
    assert.equal(up.controller.isUptrend(), true);
    assert.equal(up.controller.getPaceMultiplier(), 1);
    assert.equal(up.controller.getLadderShare(), 1);

    const unknown = setup({
      config: { aggressivenessAutoFollow: false, autoAggressivenessEnabled: true },
      candles: CANDLES.short, allocated: 500,
    });
    await unknown.controller.refresh(true);
    assert.equal(unknown.controller.getPaceMultiplier(), pacedMultiplier('moderate', 0.5), 'pacing still applies without a trend');
  });

  it('report the status fields', async () => {
    const { controller } = setup({ candles: CANDLES.rising, config: { aggressivenessAutoFollow: false } });
    await controller.refresh(true);
    const status = controller.getStatus();
    assert.deepEqual(Object.keys(status).sort(), [
      'active', 'advisory', 'appliedAt', 'autoFollow', 'currentLevel', 'inactiveReason', 'lastError', 'pacing', 'recommendation', 'used',
    ]);
    assert.deepEqual(Object.keys(status.recommendation ?? {}).sort(), [
      'asOf', 'cashLowered', 'distancePct', 'level', 'reason', 'sma200', 'sma50', 'target', 'trendLevel', 'votes',
    ]);
    assert.equal(status.active, true);
    assert.equal(status.inactiveReason, null);
    assert.equal(status.currentLevel, 'moderate');
    assert.equal(status.autoFollow, false);
  });
});

describe('saving only while auto-follow is on disk', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const paths = require('../src/config/paths');
  const configUtils = require('../src/config/config-utils');

  it('updateRegimeConfigIf writes nothing when the stored block fails the check', async () => {
    const originalDataDir = paths.DATA_DIR;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aggr-save-if-'));
    paths.DATA_DIR = root;
    configUtils._resetConfigCacheForTests();
    try {
      await configUtils.updateFundConfigAsync('coinbase', 'BTC-USDC', {
        productId: 'BTC-USDC', regime: { aggressiveness: 'moderate', aggressivenessAutoFollow: false },
      });
      const following = (/** @type {Record<string, any>} */ saved) => saved.aggressivenessAutoFollow === true;
      assert.equal(configUtils.updateRegimeConfigIf('coinbase', 'BTC-USDC', { aggressiveness: 'maximum' }, following), false);
      assert.equal(configUtils.getRegimeConfig('coinbase', 'BTC-USDC').aggressiveness, 'moderate');
      configUtils.updateRegimeConfig('coinbase', 'BTC-USDC', { aggressivenessAutoFollow: true });
      assert.equal(configUtils.updateRegimeConfigIf('coinbase', 'BTC-USDC', { aggressiveness: 'maximum' }, following), true);
      assert.equal(configUtils.getRegimeConfig('coinbase', 'BTC-USDC').aggressiveness, 'maximum');
    } finally {
      paths.DATA_DIR = originalDataDir;
      configUtils._resetConfigCacheForTests();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('engine wiring (real config file)', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const paths = require('../src/config/paths');
  const configUtils = require('../src/config/config-utils');
  const { createIsolatedDataDir } = require('./test-data-dir');
  // Lets a test change the file just after the engine reads its saved config,
  // as a gateway save landing between that read and the write would. Installed
  // before the engine module captures getRegimeConfig.
  /** @type {null | ((pair: string) => void)} */
  let afterSavedRead = null;
  const realGetRegimeConfig = configUtils.getRegimeConfig;
  configUtils.getRegimeConfig = (exchange, fundPair) => {
    const result = realGetRegimeConfig(exchange, fundPair);
    const hook = afterSavedRead;
    afterSavedRead = null;
    hook?.(/** @type {string} */ (fundPair));
    return result;
  };
  after(() => { configUtils.getRegimeConfig = realGetRegimeConfig; });
  const { createRegimeEngine } = require('../src/regime/regime-engine');
  const { prepareConfigUpdate, persistConfigUpdate } = require('../src/routes/config-update');
  const { tradeEvents } = require('../src/trade-events');

  const EX = 'coinbase';
  const isolated = createIsolatedDataDir('aggr-controller-engine');
  const originalDataDir = paths.DATA_DIR;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aggr-controller-config-'));
  paths.DATA_DIR = root;
  configUtils._resetConfigCacheForTests();
  /** @type {any[]} */
  const engines = [];
  after(() => {
    for (const engine of engines) engine._test.clearTimers();
    paths.DATA_DIR = originalDataDir;
    configUtils._resetConfigCacheForTests();
    fs.rmSync(root, { recursive: true, force: true });
    isolated.cleanup();
  });

  const PAIRS = ['BTC-USDC', 'ETH-USDC', 'SOL-USDC', 'XRP-USDC', 'ADA-USDC', 'DOT-USDC', 'LTC-USDC', 'AVAX-USDC'];
  /**
   * A live fund on Moderate with auto-follow on, a running engine whose macro
   * supplies `candles`, and a wallet read the test releases by hand.
   */
  const makeFund = async (/** @type {{timestamp: number, close: number}[]} */ candles, dryRun = false) => {
    const fundPair = /** @type {string} */ (PAIRS.shift());
    await configUtils.updateFundConfigAsync(EX, fundPair, {
      productId: fundPair,
      regime: {
        ...configUtils.getAggressivenessPresets().moderate, aggressiveness: 'moderate',
        aggressivenessAutoFollow: true, macroEnabled: true, longTermBiasEnabled: true,
        maxUsdcDeployed: 1000, baseSizeUsdc: 40,
      },
    });
    const engine = createRegimeEngine(EX, fundPair, { productId: fundPair, dryRun });
    engines.push(engine);
    const wallet = deferred();
    engine._test.setAdapter({ getAccountBalance: () => wallet.promise });
    engine._test.setMacroRegime({
      getDailyCandles: () => candles, getState: () => ({}), getRecoveryLevels: () => null,
      stop() {}, updateConfig() {},
    });
    engine._test.setRunning(true);
    /** @type {any[]} */
    const events = [];
    const listener = (/** @type {any} */ event) => { if (event.type === 'aggressiveness_changed') events.push(event); };
    tradeEvents.on('trade', listener);
    after(() => tradeEvents.off('trade', listener));
    return { engine, wallet, events, pair: fundPair };
  };
  const tick = () => new Promise(resolve => setImmediate(resolve));
  // Fake real time: the candles end yesterday relative to NOW.
  const withNow = (/** @type {import('node:test').TestContext} */ t) => t.mock.timers.enable({ apis: ['Date'], now: NOW });

  it('follows the recommendation on disk and in memory, keeping the fund base size', async (t) => {
    withNow(t);
    const { engine, wallet, events, pair } = await makeFund(CANDLES.rising);
    const refreshing = engine._test.refreshAggressiveness(true);
    wallet.resolve({ available: '1010' });
    await refreshing;
    const saved = configUtils.getRegimeConfig(EX, pair);
    assert.equal(saved.aggressiveness, 'maximum');
    assert.equal(saved.kFactor, configUtils.getAggressivenessPresets().maximum.kFactor);
    assert.equal(saved.baseSizeUsdc, 40);
    assert.equal(engine._getConfig().aggressiveness, 'maximum');
    assert.equal(events.length, 1);
    assert.equal(engine.getStatus().aggressiveness.currentLevel, 'maximum');
  });

  it("lets the operator's manual level save win over an in-flight refresh", async (t) => {
    withNow(t);
    const { engine, wallet, events, pair } = await makeFund(CANDLES.falling);
    const aggressive = configUtils.getAggressivenessPresets().aggressive;
    const refreshing = engine._test.refreshAggressiveness(true);
    await tick();
    // The operator applies Aggressive by hand while the engine awaits the
    // wallet. The gateway writes the file first and tells the engine after:
    // hold the engine message until the refresh has finished.
    const prepared = prepareConfigUpdate({
      exchange: EX, pair, updates: {}, rawRegime: { ...aggressive, aggressiveness: 'aggressive' },
    });
    assert.equal(prepared.valid, true);
    /** @type {any} */
    let delivered = null;
    const result = await persistConfigUpdate(EX, pair, prepared, {
      request: async (/** @type {string} */ _channel, /** @type {any} */ updates) => {
        delivered = updates;
        return { success: true };
      },
    });
    assert.equal(result.applied, true);
    wallet.resolve({ available: '1010' });
    await refreshing;
    assert.equal(engine._getConfig().aggressiveness, 'moderate', 'the engine did not apply its own level');
    engine.updateConfig(delivered);
    const saved = configUtils.getRegimeConfig(EX, pair);
    assert.equal(saved.aggressiveness, 'aggressive');
    assert.equal(saved.aggressivenessAutoFollow, false);
    assert.equal(saved.kFactor, aggressive.kFactor);
    assert.equal(engine._getConfig().aggressiveness, 'aggressive');
    assert.equal(engine._getConfig().kFactor, aggressive.kFactor);
    assert.deepEqual(events, []);
  });

  it('writes nothing when the saved config turns Auto-follow off between the read and the save', async (t) => {
    withNow(t);
    const { engine, wallet, events, pair } = await makeFund(CANDLES.rising);
    const refreshing = engine._test.refreshAggressiveness(true);
    await tick();
    // The next saved-config read returns Auto-follow on; the file then flips off
    // before the save takes the lock.
    afterSavedRead = (readPair) => configUtils.updateRegimeConfig(EX, readPair, { aggressivenessAutoFollow: false });
    wallet.resolve({ available: '1010' });
    await refreshing;
    assert.equal(afterSavedRead, null, 'the controller read the saved config');
    const saved = configUtils.getRegimeConfig(EX, pair);
    assert.equal(saved.aggressiveness, 'moderate');
    assert.equal(saved.aggressivenessAutoFollow, false);
    assert.equal(engine._getConfig().aggressiveness, 'moderate');
    assert.deepEqual(events, []);
  });

  it('recomputes the cached level when the engine applies a config update', async () => {
    const { engine } = await makeFund(CANDLES.rising);
    assert.equal(engine.getStatus().aggressiveness.currentLevel, 'moderate');
    engine.updateConfig({ ...configUtils.getAggressivenessPresets().conservative, aggressiveness: 'conservative', aggressivenessAutoFollow: false });
    assert.equal(engine.getStatus().aggressiveness.currentLevel, 'conservative');
  });

  it('a dry-run reset undoes a paper level change and recomputes the cached level', async (t) => {
    withNow(t);
    const { engine, pair } = await makeFund(CANDLES.rising, true);
    await engine._test.refreshAggressiveness(true);
    assert.equal(engine._getConfig().aggressiveness, 'maximum', 'dry-run follows in memory');
    assert.equal(configUtils.getRegimeConfig(EX, pair).aggressiveness, 'moderate', 'and never on disk');
    assert.equal(engine.resetDryRun(), true);
    const saved = configUtils.getRegimeConfig(EX, pair);
    assert.equal(engine._getConfig().aggressiveness, 'moderate');
    for (const key of PRESET_KEYS) assert.equal(engine._getConfig()[key], saved[key], key);
    assert.equal(engine.getStatus().aggressiveness.currentLevel, 'moderate');
  });

  it('writes nothing when the engine stops during a refresh', async (t) => {
    withNow(t);
    const { engine, wallet, events, pair } = await makeFund(CANDLES.falling);
    const savedBefore = configUtils.getRegimeConfig(EX, pair);
    const memoryBefore = { ...engine._getConfig() };
    const refreshing = engine._test.refreshAggressiveness(true);
    await tick();
    await engine.stop();
    wallet.resolve({ available: '1010' });
    await refreshing;
    assert.deepEqual(configUtils.getRegimeConfig(EX, pair), savedBefore);
    assert.deepEqual({ ...engine._getConfig() }, memoryBefore);
    assert.deepEqual(events, []);
  });

  it('reports the controller as top-level aggressiveness, null with macro off', async () => {
    const { engine } = await makeFund(CANDLES.rising);
    const status = engine.getStatus().aggressiveness;
    assert.equal(status.active, true);
    assert.equal(status.autoFollow, true);
    engine._test.setMacroRegime(null);
    assert.equal(engine.getStatus().aggressiveness, null);
  });
});
