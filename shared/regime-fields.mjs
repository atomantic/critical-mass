// @ts-check
/** Canonical regime settings, grouped in fund-editor display order. */

// Node schedules larger delays at 1 ms.
export const MAX_TIMER_DELAY_MS = 2_147_483_647;
// Any positive finite amount: a BTC-quoted pair sizes orders well below 1, and
// maxUsdcDeployed and maxAssetExposure already bound exposure.
export const BASE_SIZE_USDC_BOUNDS = Object.freeze({ min: 0, max: Number.MAX_VALUE, exclusiveMin: true });
export const MERGE_PROXIMITY_BOUNDS = { min: 0.25, max: 3, default: 1 };
export const MAX_USDC_DEPLOYED_MIN = 0;
export const AGGRESSIVENESS_LEVELS = /** @type {const} */ (['conservative', 'moderate', 'aggressive', 'maximum']);
export const ENTRY_MODE_LABELS = Object.freeze(/** @type {const} */ ({
  reactive: 'Single orders',
  ladder: 'Ladder',
}));

/**
 * @typedef {{
 *   key: string, card: string, group?: string, editable: boolean, label: string, labelDetail?: string, hint?: string, errorLabel?: string,
 *   optional?: true, preset?: {order: number} & Record<typeof AGGRESSIVENESS_LEVELS[number], number>
 * } & (
 *   {type: 'boolean', default: boolean, input: 'toggle', checkbox?: true} |
 *   {type: 'string', default: string, input: 'select', enum: readonly string[], optionLabels?: Record<string, string>} |
 *   {type: 'number', default: number, input: 'number'|'duration', min: number, max: number,
 *    integer?: true, allowZero?: true, exclusiveMin?: true, editDecimals?: number, clampOnEdit?: true}
 * )} RegimeFieldDefinition
 */

// Editor copy can interpolate the fund currencies and the declared bounds.
/** @satisfies {readonly RegimeFieldDefinition[]} */
export const REGIME_FIELDS = /** @type {const} */ ([
  // Aggressiveness
  {
    key: 'aggressiveness', default: 'moderate', type: 'string', enum: AGGRESSIVENESS_LEVELS,
    card: 'aggressiveness', input: 'select', editable: true, label: 'Aggressiveness Level',
    optional: true,
  },

  // Volatility clock
  {
    key: 'baseSizeUsdc', default: 50, type: 'number', ...BASE_SIZE_USDC_BOUNDS,
    card: 'volatilityClock', input: 'number', editable: true, label: 'Base Size ({quoteCurrency})',
    hint: 'Amount per single order, before multipliers. In a ladder it sets how many rungs the budget is split into.',
    errorLabel: 'Base Size',
  },
  {
    // 0 removes the price trigger (the ladder reads it as unset).
    key: 'kFactor', default: 0.65, type: 'number', min: 0, max: Number.MAX_VALUE, exclusiveMin: true,
    card: 'volatilityClock', input: 'number', editable: true, label: 'k Factor', labelDetail: 'ATR mult',
    hint: 'Higher = longer waits between entries',
    preset: { order: 1, conservative: 0.8, moderate: 0.65, aggressive: 0.5, maximum: 0.3 },
  },
  {
    // An average needs at least one candle; below 1 the smoothing yields NaN.
    key: 'atrPeriod', default: 14, type: 'number', min: 1, max: Number.MAX_VALUE,
    card: 'volatilityClock', input: 'number', editable: true, label: 'ATR Period',
    hint: '# of candles for ATR calculation',
  },
  {
    // Entries are REST orders: sub-second pacing trips exchange rate limits.
    // The ceiling is the largest timer delay.
    key: 'minIntervalMs', default: 120000, type: 'number', min: 1000, max: MAX_TIMER_DELAY_MS,
    card: 'volatilityClock', input: 'duration', editable: true, label: 'Min Interval',
    hint: 'Fastest allowed entry interval',
    preset: { order: 2, conservative: 180000, moderate: 120000, aggressive: 90000, maximum: 60000 },
  },
  {
    // Entries are REST orders: sub-second pacing trips exchange rate limits.
    // The ceiling is the largest timer delay.
    key: 'maxIntervalMs', default: 3600000, type: 'number', min: 1000, max: MAX_TIMER_DELAY_MS,
    card: 'volatilityClock', input: 'duration', editable: true, label: 'Max Interval',
    hint: 'Slowest entry interval (low-vol cap)',
    preset: { order: 3, conservative: 7200000, moderate: 3600000, aggressive: 2400000, maximum: 1200000 },
  },
  {
    key: 'entryMinGapPct', default: 0, type: 'number', min: 0, max: 50,
    card: 'volatilityClock', input: 'number', editable: true, label: 'Min Gap From Open Positions %',
    hint: 'Skip a single buy priced within this % of the average cost of a position that has not sold yet, so buys spread out and a price level frees up when it sells. Positions that together cost under a quarter of the base buy size do not count. Ladder rungs are not affected (0 = off).',
  },
  {
    key: 'entryUnsoldWaitMs', default: 0, type: 'number', min: 0, max: MAX_TIMER_DELAY_MS,
    card: 'volatilityClock', input: 'duration', editable: true, label: 'Wait Unless Last Buy Sold',
    hint: 'After a buy fills, wait this long before the next single buy, unless the position holding it sells first. Ladder rungs are not affected (0 = off).',
  },
  {
    key: 'minBuyEnabled', default: false, type: 'boolean',
    card: 'volatilityClock', group: 'minimumBuy', input: 'toggle', editable: true, label: 'Minimum Buy',
    hint: 'Buy at the market price when limit bids have not bought the amount below within the interval. Pays the higher taker fee. Single orders only; paused while a ladder is in use.',
  },
  {
    key: 'minBuyUsdc', default: 100, type: 'number', min: 0, max: Number.MAX_VALUE, exclusiveMin: true,
    card: 'volatilityClock', group: 'minimumBuyTuning', input: 'number', editable: true, label: 'Minimum Buy Amount ({quoteCurrency})',
    hint: 'Least to buy in every interval. Limit bids that fill count toward it.',
    errorLabel: 'Minimum Buy Amount',
  },
  {
    key: 'minBuyIntervalMs', default: 3600000, type: 'number', min: 300000, max: 604800000,
    card: 'volatilityClock', group: 'minimumBuyTuning', input: 'duration', editable: true, label: 'Minimum Buy Interval',
    hint: 'Restarts each time the fund has bought the amount. Missed intervals are not made up.',
  },

  // Regime scaling
  {
    key: 'harvestScale', default: 1, type: 'number', min: 0, max: 10,
    card: 'regimeScaling', input: 'number', editable: true, label: 'Harvest Scale',
    hint: 'Size multiplier in calm, mean-reverting markets. Ladders are not resized.',
  },
  {
    key: 'cautionScale', default: 0.5, type: 'number', min: 0, max: 10,
    card: 'regimeScaling', input: 'number', editable: true, label: 'Caution Scale',
    hint: 'Size multiplier during elevated volatility. Ladders are not resized.',
    preset: { order: 8, conservative: 0.15, moderate: 0.35, aggressive: 0.6, maximum: 1 },
  },
  {
    key: 'cautionTpMult', default: 1.5, type: 'number', min: 0.5, max: 5,
    card: 'regimeScaling', input: 'number', editable: true, label: 'Caution TP Multiplier',
    hint: 'Widens the take-profit % while the regime is CAUTION (1 = no widening)',
  },
  {
    key: 'trendScale', default: 0, type: 'number', min: 0, max: 10,
    card: 'regimeScaling', input: 'number', editable: true, label: 'Trend Scale',
    hint: 'Size multiplier in strong trends (0 = no entries). Ladders are not resized.',
    preset: { order: 9, conservative: 0, moderate: 0.1, aggressive: 0.25, maximum: 0.5 },
  },
  {
    // Size auto-management divides by this.
    key: 'maxCycleBuys', default: 500, type: 'number', min: 1, max: Number.MAX_VALUE,
    card: 'regimeScaling', input: 'number', editable: true, label: 'Max Cycle Buys',
    hint: 'Max buys per cycle before pausing entries',
  },
  {
    // 0 is read as unset.
    key: 'minOrderSizeUsdc', default: 5, type: 'number', min: 0, max: Number.MAX_VALUE, exclusiveMin: true,
    card: 'regimeScaling', input: 'number', editable: true, label: 'Min Order Size ({quoteCurrency})',
    hint: 'Floor for order size after all multipliers',
    errorLabel: 'Min Order Size',
  },

  // Entry mode and ladder
  {
    key: 'entryMode', default: 'reactive', type: 'string', enum: ['reactive', 'ladder'],
    card: 'entryModeLadder', input: 'select', editable: true, label: 'Entry Mode',
    optionLabels: ENTRY_MODE_LABELS,
    hint: 'Single orders: one order per trigger. Ladder: multiple orders spread across price levels',
    optional: true,
  },
  {
    key: 'ladderAutoSwitch', default: false, type: 'boolean',
    card: 'entryModeLadder', group: 'autoSwitch', input: 'toggle', checkbox: true, editable: true, label: 'Auto-Switch on Vol',
    hint: 'Switch from Single orders to Ladder when vol spikes',
    optional: true,
  },
  {
    key: 'ladderAutoSwitchVolMult', default: 2, type: 'number', min: 1, max: 10,
    card: 'entryModeLadder', group: 'volatility', input: 'number', editable: true, label: 'Auto-Switch Vol Mult',
    hint: 'Switch to ladder when realized volatility reaches this multiple of its baseline (1.5 = 50% above)',
    optional: true,
  },
  {
    // At 100 the floor price is 0 (a rung cannot be priced); 0 is read as unset.
    key: 'ladderMaxAthDropPct', default: 80, type: 'number', min: 0, max: 99.9, exclusiveMin: true,
    card: 'entryModeLadder', group: 'ladder', input: 'number', editable: true, label: 'Max ATH Drop %',
    hint: 'Floor = ATH × (1 - this/100). 80 means lowest bid at 20% of ATH',
    optional: true,
  },
  {
    key: 'ladderMinSpacingPct', default: 0.5, type: 'number', min: 0.01, max: 5,
    card: 'entryModeLadder', group: 'ladder', input: 'number', editable: true, label: 'Min Spacing %',
    hint: 'Minimum gap between adjacent rungs',
    optional: true,
  },
  {
    key: 'ladderSpacingMode', default: 'sqrt', type: 'string', enum: ['linear', 'sqrt', 'exponential'],
    card: 'entryModeLadder', group: 'ladder', input: 'select', editable: true, label: 'Spacing Mode',
    optionLabels: {
      linear: 'Linear (even spacing)',
      sqrt: 'Sqrt (denser near bottom)',
      exponential: 'Exponential (denser near top)',
    },
    hint: 'How orders are distributed across the price range',
    optional: true,
  },
  {
    key: 'ladderSizeMode', default: 'fibonacci', type: 'string', enum: ['flat', 'linear', 'sqrt', 'fibonacci'],
    card: 'entryModeLadder', group: 'ladder', input: 'select', editable: true, label: 'Size Mode',
    optionLabels: {
      fibonacci: 'Fibonacci (escalating at bottom)',
      flat: 'Flat (equal sizes)',
      linear: 'Linear (larger at bottom)',
      sqrt: 'Sqrt (moderate scaling)',
    },
    hint: 'How order sizes scale across the ladder',
    optional: true,
  },

  // Take-profit
  {
    key: 'tpMult', default: 1, type: 'number', min: 0.1, max: 10,
    card: 'takeProfit', input: 'number', editable: true, label: 'TP Multiplier',
    hint: 'Scales the swing range of the last three 5-minute candles',
  },
  {
    // A take-profit at or below 0 would sell at or below cost.
    key: 'tpMinPercent', default: 2, type: 'number', min: 0.01, max: Number.MAX_VALUE,
    card: 'takeProfit', input: 'number', editable: true, label: 'TP Min %',
    hint: 'Floor for automatic take-profits. Manual and recovery targets ignore it.',
  },
  {
    // A take-profit at or below 0 would sell at or below cost.
    key: 'tpMaxPercent', default: 15, type: 'number', min: 0.1, max: Number.MAX_VALUE,
    card: 'takeProfit', input: 'number', editable: true, label: 'TP Max %',
    hint: 'Ceiling for the smallest bodies. Larger tiers multiply it, up to 10×.',
  },
  {
    key: 'holdbackRatio', default: 0.5, type: 'number', min: 0, max: 1,
    card: 'takeProfit', input: 'number', editable: true, label: 'Holdback Ratio',
    hint: 'Base share of gross TP profit allocated to retained asset ({min}-{max})',
  },
  {
    key: 'tpFeeBasis', default: 'maker', type: 'string', enum: ['maker', 'taker'],
    card: 'takeProfit', input: 'select', editable: true, label: 'Fee Floor Rate',
    optionLabels: {
      maker: 'Maker (resting sells)',
      taker: 'Taker (safer, higher floor)',
    },
    hint: "Which of the account's fee rates a take-profit must clear. Take-profits rest on the book and pay maker. Only Sell now can pay taker, and it always clears the taker rate.",
    optional: true,
  },
  {
    key: 'recoveryTargetsEnabled', default: false, type: 'boolean',
    card: 'takeProfit', group: 'recovery', input: 'toggle', editable: true, label: 'Recovery Targets',
    hint: "When the price falls well below a body's cost, move its sell to the 200-hour, 20-day or 50-day EMA (never below a profit) and merge bodies aiming at the same average. Needs Macro Regime. Live trading only.",
    errorLabel: 'Recovery Targets',
  },
  {
    // A negative drop would treat a body above its cost as stranded; a price can never fall 100% below it.
    key: 'recoveryStrandedPct', default: 10, type: 'number', min: 0, max: 99.9,
    card: 'takeProfit', group: 'recoveryTuning', input: 'number', editable: true, label: 'Stranded Below Cost %',
    hint: "How far the price must fall below a body's average cost before it gets a recovery target",
  },
  {
    key: 'recoveryRetargetPct', default: 1.5, type: 'number', min: 0.25, max: 10,
    card: 'takeProfit', group: 'recoveryTuning', input: 'number', editable: true, label: 'Re-target Step %',
    hint: 'Minimum drop before a recovery sell is moved lower',
  },

  // Regime detection
  {
    // At 0 or below every candle is a trend and TREND never exits.
    key: 'momentumMult', default: 1.5, type: 'number', min: 0, max: Number.MAX_VALUE, exclusiveMin: true,
    card: 'regimeDetection', input: 'number', editable: true, label: 'Momentum Mult',
    hint: 'Candle momentum threshold (×10 bps), amplified by trade imbalance when available',
  },
  {
    // A volatility ratio is never negative, so 0 or below is always CAUTION.
    key: 'volExpansionMult', default: 1.5, type: 'number', min: 0, max: Number.MAX_VALUE, exclusiveMin: true,
    card: 'regimeDetection', input: 'number', editable: true, label: 'Vol Expansion',
    hint: 'Enter CAUTION when realized volatility reaches this multiple of its baseline',
  },
  {
    key: 'volContractionMult', default: 1.2, type: 'number', min: 0.5, max: 3,
    card: 'regimeDetection', input: 'number', editable: true, label: 'Vol Contraction',
    hint: 'Return to HARVEST when realized volatility falls to this multiple of its baseline',
  },
  {
    key: 'vwapPeriodHours', default: 4, type: 'number', min: 1, max: 168,
    card: 'regimeDetection', input: 'number', editable: true, label: 'VWAP Hours',
    hint: 'Rolling window for VWAP calculation',
  },
  {
    key: 'trendConfirmationPeriods', default: 5, type: 'number', min: 1, max: 100, integer: true,
    card: 'regimeDetection', input: 'number', editable: true, label: 'Trend Confirm Periods',
    hint: 'Consecutive momentum periods to confirm TREND',
  },

  // Celestial hierarchy
  {
    key: 'maxCelestialBodies', default: 10, type: 'number', min: 1, max: 1000, integer: true,
    card: 'celestialHierarchy', input: 'number', editable: true, label: 'Max Celestial Bodies', editDecimals: 0,
    hint: 'Max concurrent body TP orders ({min}-{max})',
  },
  {
    key: 'mergeProximityScale', type: 'number', ...MERGE_PROXIMITY_BOUNDS,
    card: 'celestialHierarchy', input: 'number', editable: true, label: 'Merge Proximity Scale', editDecimals: 2, clampOnEdit: true,
    hint: 'How aggressively bodies merge ({min}=conservative, {default}=default, {max}=aggressive)',
    optional: true,
    preset: { order: 11, conservative: 0.5, moderate: 1, aggressive: 1.5, maximum: 2.5 },
  },

  // Macro
  {
    key: 'macroEnabled', default: false, type: 'boolean',
    card: 'macro', group: 'switch', input: 'toggle', editable: true, label: 'Enable Macro Regime',
    errorLabel: 'Macro Regime',
  },
  {
    // Each update polls exchange candles (rate limits); the ceiling is the
    // largest timer delay.
    key: 'macroUpdateIntervalMs', default: 300000, type: 'number', min: 60000, max: MAX_TIMER_DELAY_MS,
    card: 'macro', input: 'duration', editable: true, label: 'Update Interval',
    hint: 'How often to re-score macro (at least {minMinutes} min)',
    errorLabel: 'Update Interval (ms)',
  },
  {
    key: 'aggressivenessSuggestionHours', default: 6, type: 'number', min: 0.01, max: 720,
    card: 'macro', input: 'number', editable: true, label: 'Suggestion Delay (hours)',
    hint: 'How long the recommended level must differ from the current level before an advisory ({min}–{max}). Advisories never switch presets automatically.',
  },
  {
    key: 'macroHysteresis', default: 5, type: 'number', min: 0, max: 20,
    card: 'macro', input: 'number', editable: true, label: 'Hysteresis',
    hint: 'Score buffer to prevent mode chatter ({min}–{max})',
  },
  {
    key: 'macroAccumulationThreshold', default: -15, type: 'number', min: -100, max: 100,
    card: 'macro', input: 'number', editable: true, label: 'Accumulation Threshold',
    hint: 'Score below this = ACCUMULATION',
  },
  {
    key: 'macroDeclineThreshold', default: -50, type: 'number', min: -100, max: 100,
    card: 'macro', input: 'number', editable: true, label: 'Decline Threshold',
    hint: 'Score below this = DECLINE',
  },
  {
    key: 'macroMarkupThreshold', default: 35, type: 'number', min: -100, max: 100,
    card: 'macro', input: 'number', editable: true, label: 'Markup Threshold',
    hint: 'Score above this = MARKUP',
  },
  {
    key: 'macroAccumulationSizeMult', default: 1.3, type: 'number', min: 0.1, max: 3, allowZero: true,
    card: 'macro', group: 'accumulation', input: 'number', editable: true, label: 'Size',
    hint: '0 pauses new automatic entries. Otherwise use {min}–{max}.',
    errorLabel: 'Accumulation Size',
  },
  {
    key: 'macroAccumulationTpMult', default: 0.85, type: 'number', min: 0.1, max: 3,
    card: 'macro', group: 'accumulation', input: 'number', editable: true, label: 'TP',
    hint: 'Tighter, not below TP Min %',
    errorLabel: 'Accumulation TP',
  },
  {
    key: 'macroAccumulationOffsetMult', default: 0.8, type: 'number', min: 0.1, max: 3,
    card: 'macro', group: 'accumulation', input: 'number', editable: true, label: 'Offset',
    hint: 'Tighter',
    errorLabel: 'Accumulation Offset',
  },
  {
    key: 'macroMarkupSizeMult', default: 0.7, type: 'number', min: 0.1, max: 3, allowZero: true,
    card: 'macro', group: 'markup', input: 'number', editable: true, label: 'Size',
    hint: '0 pauses new automatic entries. Otherwise use {min}–{max}.',
    errorLabel: 'Markup Size',
  },
  {
    key: 'macroMarkupTpMult', default: 1.3, type: 'number', min: 0.1, max: 3,
    card: 'macro', group: 'markup', input: 'number', editable: true, label: 'TP',
    hint: 'Wider',
    errorLabel: 'Markup TP',
  },
  {
    key: 'macroMarkupOffsetMult', default: 1.2, type: 'number', min: 0.1, max: 3,
    card: 'macro', group: 'markup', input: 'number', editable: true, label: 'Offset',
    hint: 'Wider',
    errorLabel: 'Markup Offset',
  },
  {
    key: 'macroDeclineSizeMult', default: 0.4, type: 'number', min: 0.1, max: 3, allowZero: true,
    card: 'macro', group: 'decline', input: 'number', editable: true, label: 'Size',
    hint: '0 pauses new automatic entries. Otherwise use {min}–{max}.',
    errorLabel: 'Decline Size',
  },
  {
    key: 'macroDeclineTpMult', default: 0.7, type: 'number', min: 0.1, max: 3,
    card: 'macro', group: 'decline', input: 'number', editable: true, label: 'TP',
    hint: 'Tighter, not below TP Min %',
    errorLabel: 'Decline TP',
  },
  {
    key: 'macroDeclineOffsetMult', default: 1.5, type: 'number', min: 0.1, max: 3,
    card: 'macro', group: 'decline', input: 'number', editable: true, label: 'Offset',
    hint: 'Wider',
    errorLabel: 'Decline Offset',
  },
  {
    key: 'longTermBiasEnabled', default: true, type: 'boolean',
    card: 'macro', group: 'bias', input: 'toggle', editable: true, label: 'Long-Term Bias',
    hint: 'Score the current price against daily candle history.',
  },
  {
    key: 'aggressivenessAutoFollow', default: false, type: 'boolean',
    card: 'macro', group: 'bias', input: 'toggle', editable: true, label: 'Auto-follow Recommendation',
    hint: 'Apply the recommended aggressiveness level automatically.',
  },
  {
    key: 'cashPacingEnabled', default: false, type: 'boolean',
    card: 'macro', group: 'bias', input: 'toggle', editable: true, label: 'Cash Pacing',
    hint: 'Unless the long-term trend is up, make buys smaller, then less frequent, as cash runs low. Aggressive and Maximum are never slowed, even in a downtrend.',
  },
  {
    // 0 is read as unset (the store uses at least 60 days). History is fetched in
    // 300-day pages; no crypto market is 20 years old, so more only asks for empty pages.
    key: 'longTermLookbackDays', default: 365, type: 'number', min: 1, max: 7300, integer: true,
    card: 'macro', group: 'bias', input: 'number', editable: true, label: 'Long-Term Lookback Days',
    hint: 'Daily candle window (minimum effective lookback of 60 days).',
  },
  {
    key: 'longTermUpdateIntervalMs', default: 3600000, type: 'number', min: 60000, max: MAX_TIMER_DELAY_MS, integer: true,
    card: 'macro', group: 'bias', input: 'duration', editable: true, label: 'Long-Term Update Interval',
    hint: 'How often to refresh daily candle history.',
  },

  // TP auto-management
  {
    key: 'tpAutoManaged', default: false, type: 'boolean',
    card: 'tpAutoManagement', group: 'switch', input: 'toggle', editable: true, label: 'Enable Auto-Management',
    errorLabel: 'TP Auto-Management',
  },
  {
    key: 'tpEvaluationCycles', default: 5, type: 'number', min: 1, max: 100,
    card: 'tpAutoManagement', input: 'number', editable: true, label: 'Evaluation Cycles',
    hint: 'Re-evaluate TP after this many completed take-profit sales',
  },
  {
    key: 'tpEvaluationMaxHours', default: 24, type: 'number', min: 1, max: 168,
    card: 'tpAutoManagement', input: 'number', editable: true, label: 'Eval Max Hours',
    hint: 'Elapsed hours that trigger TP re-evaluation on the next completed take-profit sale',
  },
  {
    key: 'tpMinSampleSize', default: 10, type: 'number', min: 3, max: 100,
    card: 'tpAutoManagement', input: 'number', editable: true, label: 'Min Sample Size',
    hint: 'Minimum completed take-profit sales before TP auto-adjust',
  },
  {
    key: 'tpMaxChangePercent', default: 25, type: 'number', min: 5, max: 50,
    card: 'tpAutoManagement', input: 'number', editable: true, label: 'Max Change %',
    hint: 'Max single adjustment to TP values',
  },
  {
    key: 'tpAbsoluteMin', default: 0.05, type: 'number', min: 0.01, max: 1,
    card: 'tpAutoManagement', input: 'number', editable: true, label: 'TP Absolute Min %',
    hint: 'Lowest TP Min % that auto-management may set',
  },
  {
    // 0 is read as unset.
    key: 'tpAbsoluteMax', default: 5, type: 'number', min: 0, max: Number.MAX_VALUE, exclusiveMin: true,
    card: 'tpAutoManagement', input: 'number', editable: true, label: 'TP Absolute Max %',
    hint: 'Highest TP Max % that auto-management may set. Larger bodies can still sell above it.',
  },

  // Size auto-management
  {
    key: 'sizeAutoManaged', default: false, type: 'boolean',
    card: 'sizeAutoManagement', group: 'switch', input: 'toggle', editable: true, label: 'Enable Size Auto-Management',
    hint: 'Adjust base order size and the deployment cap using completed cycles and fund equity. Live trading only, and only while no other fund on this exchange uses the same quote currency.',
    errorLabel: 'Size Auto-Management',
  },
  {
    key: 'sizeEvaluationCycles', default: 5, type: 'number', min: 1, max: 100,
    card: 'sizeAutoManagement', input: 'number', editable: true, label: 'Evaluation Cycles',
    hint: 'Re-evaluate sizing after this many completed cycles',
    errorLabel: 'Size Evaluation Cycles',
  },
  {
    key: 'sizeEvaluationMaxHours', default: 24, type: 'number', min: 1, max: 168,
    card: 'sizeAutoManagement', input: 'number', editable: true, label: 'Eval Max Hours',
    hint: 'Elapsed hours that trigger re-evaluation on the next completed cycle',
    errorLabel: 'Size Eval Max Hours',
  },
  {
    key: 'sizeMinSampleSize', default: 5, type: 'number', min: 1, max: 50,
    card: 'sizeAutoManagement', input: 'number', editable: true, label: 'Min Sample Size',
    hint: 'Minimum completed cycles before adjusting size',
    errorLabel: 'Size Min Sample Size',
  },
  {
    key: 'sizeTargetUtilization', default: 0.9, type: 'number', min: 0.5, max: 0.99,
    card: 'sizeAutoManagement', input: 'number', editable: true, label: 'Target Utilization',
    hint: 'Fraction of fund equity to deploy (0.90 = 90%)',
    errorLabel: 'Size Target Utilization',
  },
  {
    key: 'sizeMaxChangePercent', default: 25, type: 'number', min: 5, max: 50,
    card: 'sizeAutoManagement', input: 'number', editable: true, label: 'Max Change %',
    hint: 'Maximum percentage change to base size and deployment cap per adjustment',
    errorLabel: 'Size Max Change %',
  },
  {
    // 0 is read as unset.
    key: 'sizeAbsoluteMinBase', default: 10, type: 'number', min: 0, max: Number.MAX_VALUE, exclusiveMin: true,
    card: 'sizeAutoManagement', input: 'number', editable: true, label: 'Min Base Size ({quoteCurrency})',
    hint: 'Lower bound for the target base order size',
    errorLabel: 'Min Base Size',
  },
  {
    // 0 is read as unset.
    key: 'sizeAbsoluteMaxBase', default: 500, type: 'number', min: 0, max: Number.MAX_VALUE, exclusiveMin: true,
    card: 'sizeAutoManagement', input: 'number', editable: true, label: 'Max Base Size ({quoteCurrency})',
    hint: 'Upper bound for the target base order size',
    errorLabel: 'Max Base Size',
  },
  {
    key: 'sizeAutoCycleBuys', default: false, type: 'boolean',
    card: 'sizeAutoManagement', group: 'cycleSwitch', input: 'toggle', editable: true, label: 'Auto-Adjust Max Cycle Buys',
    hint: 'Adjust the per-cycle buy limit using past cycle activity',
  },
  {
    // A count of buys; 0 is read as unset.
    key: 'sizeMinCycleBuys', default: 10, type: 'number', min: 1, max: Number.MAX_VALUE,
    card: 'sizeAutoManagement', group: 'cycleLimits', input: 'number', editable: true, label: 'Min Auto Cycle Buys',
    hint: 'Lowest allowed setting for the per-cycle buy limit',
  },
  {
    // A count of buys; 0 is read as unset.
    key: 'sizeMaxCycleBuys', default: 100, type: 'number', min: 1, max: Number.MAX_VALUE,
    card: 'sizeAutoManagement', group: 'cycleLimits', input: 'number', editable: true, label: 'Max Auto Cycle Buys',
    hint: 'Highest allowed setting for the per-cycle buy limit',
  },

  // Risk caps
  {
    key: 'depositedCapital', default: 0, type: 'number', min: 0, max: Number.MAX_VALUE, allowZero: true,
    card: 'riskCaps', input: 'number', editable: true, label: 'Deposited Capital',
    hint: 'Your actual cash deposits, used for return percentages and the drawdown limit (0 = auto-derive)',
  },
  {
    key: 'maxAssetExposure', default: 0, type: 'number', min: 0, max: Number.MAX_VALUE, allowZero: true,
    card: 'riskCaps', input: 'number', editable: true, label: 'Max {baseCurrency} Exposure',
    hint: 'Max {baseCurrency} the engine can hold (0 = uncapped)',
    errorLabel: 'Max Asset Exposure',
  },
  {
    key: 'maxUsdcDeployed', default: 10000, type: 'number', min: MAX_USDC_DEPLOYED_MIN, max: Number.MAX_VALUE,
    card: 'riskCaps', input: 'number', editable: true, label: 'Max Deployed ({quoteCurrency})',
    hint: 'Max {quoteCurrency} deployed across open positions and pending buys. While the fund is running, a change here counts as a deposit or withdrawal and moves Deposited Capital by the same amount. Stop the fund first to change only the limit.',
    errorLabel: 'Max Deployed',
  },
  {
    key: 'dailyBuyLimitUsdc', default: 0, type: 'number', min: 0, max: Number.MAX_VALUE,
    card: 'riskCaps', input: 'number', editable: true, label: 'Daily Buy Limit ({quoteCurrency})',
    hint: 'Most that can be bought in any 24 hours and still be held, at every level. When a buy sells, its room comes back. Ladder buys count toward it, but a ladder is not stopped by it (0 = off).',
    errorLabel: 'Daily Buy Limit',
  },
  {
    key: 'maxDrawdownPercent', default: 20, type: 'number', min: 0, max: 100, exclusiveMin: true,
    card: 'riskCaps', input: 'number', editable: true, label: 'Max Drawdown %',
    hint: 'Pause new buys when fund equity (capital + realized + held coins at market) falls this % below its peak',
  },
  {
    key: 'liquidityFactorCap', default: 2, type: 'number', min: 1, max: 10,
    card: 'riskCaps', input: 'number', editable: true, label: 'Liquidity Factor Cap',
    hint: 'Max reactive size multiplier as price drops below average cost basis',
  },
  {
    key: 'divergenceScalePct', default: 5, type: 'number', min: 0.5, max: 20,
    card: 'riskCaps', input: 'number', editable: true, label: 'Divergence Scale %',
    hint: 'Price drop below average cost where reactive sizing reaches the Liquidity Factor Cap ({min}–{max})',
  },
  {
    key: 'drawdownResetHours', default: 72, type: 'number', min: 0, max: 720,
    card: 'riskCaps', input: 'number', editable: true, label: 'Drawdown Reset (hrs)',
    hint: 'Hours at drawdown cap before auto-resuming (0 = off)',
  },
  {
    key: 'cycleResetHours', default: 72, type: 'number', min: 0, max: 720,
    card: 'riskCaps', input: 'number', editable: true, label: 'Cycle Reset (hrs)',
    hint: 'Hours at cycle buys limit before auto-resetting (0 = off)',
  },

  // Order execution
  {
    key: 'entryOffsetBps', default: 10, type: 'number', min: 0, max: 1000,
    card: 'orderExecution', input: 'number', editable: true, label: 'Entry Offset (bps)',
    hint: 'Place limit buys this many bps below the current best bid',
    preset: { order: 4, conservative: 25, moderate: 18, aggressive: 12, maximum: 5 },
  },
  {
    key: 'entryOffsetUpBps', default: 5, type: 'number', min: 0, max: 1000,
    card: 'orderExecution', input: 'number', editable: true, label: 'Entry Offset Up (bps)',
    hint: 'Offset when momentum is UP (tighter to fill before rise)',
    preset: { order: 5, conservative: 13, moderate: 9, aggressive: 6, maximum: 3 },
  },
  {
    key: 'entryOffsetDownBps', default: 15, type: 'number', min: 0, max: 1000,
    card: 'orderExecution', input: 'number', editable: true, label: 'Entry Offset Down (bps)',
    hint: 'Offset when momentum is DOWN (deeper to catch the dip)',
    preset: { order: 6, conservative: 38, moderate: 27, aggressive: 18, maximum: 8 },
  },
  {
    key: 'entryMaxRetries', default: 3, type: 'number', min: 0, max: 20, integer: true,
    card: 'orderExecution', input: 'number', editable: true, label: 'Entry Max Retries',
    hint: 'Max entry retries after post-only rejections and immediate post-only cancellations',
  },
  {
    key: 'orderStaleMs', default: 30000, type: 'number', min: 5000, max: 3600000,
    card: 'orderExecution', input: 'duration', editable: true, label: 'Order Stale Floor',
    hint: 'Min entry timeout; actual scales with offset²/ATR², capped at Max Interval',
    errorLabel: 'Order Stale Floor (ms)',
    preset: { order: 7, conservative: 300000, moderate: 180000, aggressive: 120000, maximum: 60000 },
  },
  {
    key: 'maxOpenOrders', default: 100, type: 'number', min: 1, max: 1000, integer: true,
    card: 'orderExecution', input: 'number', editable: true, label: 'Max Open Orders',
    hint: 'Max total open orders (entries, ladder rungs, and take-profit sells)',
  },
  {
    key: 'reconcileIntervalMs', default: 60000, type: 'number', min: 5000, max: MAX_TIMER_DELAY_MS, integer: true,
    card: 'orderExecution', input: 'duration', editable: true, label: 'Reconcile Interval',
    hint: 'How often to sync local state with exchange',
    errorLabel: 'Reconcile Interval (ms)',
  },
  {
    key: 'fillDriftSweepMs', default: 1800000, type: 'number', min: 60000, max: MAX_TIMER_DELAY_MS, integer: true, allowZero: true,
    card: 'orderExecution', input: 'duration', editable: true, label: 'Fill Drift Sweep',
    hint: 'How often to check exchange history for fills missing from the local ledger (0 = disabled; minimum {minSeconds}s when enabled)',
  },
  {
    key: 'outsideAccountActivity', default: false, type: 'boolean',
    card: 'orderExecution', input: 'toggle', editable: true, label: 'Outside Account Activity',
    hint: 'This exchange account also trades or holds {baseCurrency} outside this fund. The fill drift sweep stops reporting those orders and skips the account balance check. Missing fills from this fund\'s own orders still warn.',
  },

  // Safety and tail events
  {
    key: 'maxSpreadBps', default: 50, type: 'number', min: 1, max: 10000,
    card: 'safetyTail', input: 'number', editable: true, label: 'Max Spread (bps)',
    hint: 'Pause entries when bid-ask spread exceeds this',
  },
  {
    key: 'spreadPauseMs', default: 300000, type: 'number', min: 1, max: MAX_TIMER_DELAY_MS, integer: true,
    card: 'safetyTail', input: 'duration', editable: true, label: 'Spread Pause',
    hint: 'How long to pause after spread breach',
    errorLabel: 'Spread Pause (ms)',
  },
  {
    key: 'flashMoveMult', default: 3, type: 'number', min: 1, max: 20,
    card: 'safetyTail', input: 'number', editable: true, label: 'Flash Move Mult',
    hint: 'ATR multiplier for detecting sharp price moves in either direction',
  },
  {
    key: 'flashCooldownMs', default: 600000, type: 'number', min: 1, max: MAX_TIMER_DELAY_MS, integer: true,
    card: 'safetyTail', input: 'duration', editable: true, label: 'Flash Cooldown',
    hint: 'How long a flash move pauses additional buys in an active cycle. The first buy of a new cycle can still proceed.',
    errorLabel: 'Flash Cooldown (ms)',
  },
  {
    key: 'cancelEntriesOnFlash', default: true, type: 'boolean',
    card: 'safetyTail', group: 'flashSwitch', input: 'toggle', checkbox: true, editable: true, label: 'Cancel Entries on Flash',
    hint: 'Pull all pending entries during flash events',
  },

  // System health
  {
    key: 'staleDataMs', default: 30000, type: 'number', min: 1, max: MAX_TIMER_DELAY_MS, integer: true,
    card: 'systemHealth', input: 'duration', editable: true, label: 'Stale Data',
    hint: 'Enter SAFE mode if no ticker data for this long',
    errorLabel: 'Stale Data (ms)',
  },
  {
    key: 'staleOrdersMs', default: 60000, type: 'number', min: 1, max: MAX_TIMER_DELAY_MS, integer: true,
    card: 'systemHealth', input: 'duration', editable: true, label: 'Stale Orders',
    hint: 'Enter SAFE mode if no order updates arrive for this long while orders are open',
    errorLabel: 'Stale Orders (ms)',
  },
  {
    key: 'wsConnectGraceMs', default: 30000, type: 'number', min: 1, max: MAX_TIMER_DELAY_MS, integer: true,
    card: 'systemHealth', input: 'duration', editable: true, label: 'WebSocket Connect Grace',
    hint: 'Initial connection window after startup before a missing WebSocket trips SAFE mode',
  },
  {
    key: 'maxLatencyMs', default: 5000, type: 'number', min: 1, max: MAX_TIMER_DELAY_MS, integer: true,
    card: 'systemHealth', input: 'duration', editable: true, label: 'Max Latency',
    hint: 'Enter SAFE mode if API latency exceeds this',
    errorLabel: 'Max Latency (ms)',
  },
  {
    key: 'safeRecoveryMs', default: 60000, type: 'number', min: 1, max: MAX_TIMER_DELAY_MS, integer: true,
    card: 'systemHealth', input: 'duration', editable: true, label: 'Safe Recovery',
    hint: 'Time healthy before exiting SAFE mode',
    errorLabel: 'Safe Recovery (ms)',
  },
  {
    key: 'maxRestErrors', default: 5, type: 'number', min: 1, max: 100, integer: true,
    card: 'systemHealth', input: 'number', editable: true, label: 'Max REST Errors',
    hint: 'Enter SAFE mode when API errors exceed this count in a rolling 5-minute window',
  },
  {
    key: 'maxRateLimits', default: 3, type: 'number', min: 1, max: 100, integer: true,
    card: 'systemHealth', input: 'number', editable: true, label: 'Max Rate Limits',
    hint: 'Enter SAFE mode when rate-limit responses exceed this count in a rolling 5-minute window',
  },

  // Historical depth settings remain valid on disk. Funds have no depth feed to act on them.
  {
    key: 'minDepthUsdc', default: 10000, type: 'number', min: 0, max: 10000000,
    card: 'safetyTail', input: 'number', editable: false, label: 'Min Depth',
  },
  {
    key: 'depthPauseMs', default: 300000, type: 'number', min: 1, max: MAX_TIMER_DELAY_MS, integer: true,
    card: 'safetyTail', input: 'duration', editable: false, label: 'Depth Pause',
  },
]);

/** @typedef {typeof REGIME_FIELDS[number]} RegimeField */
/**
 * @template F
 * @typedef {F extends {enum: readonly (infer V)[]} ? V : F extends {type: 'number'} ? number : boolean} FieldValue
 */
/**
 * @typedef {{ [F in RegimeField as F['key']]: FieldValue<F> }} RegimeDefaults
 * @typedef {Extract<RegimeField, {optional: true}>['key']} OptionalKey
 * @typedef {Omit<RegimeDefaults, OptionalKey> & Partial<Pick<RegimeDefaults, OptionalKey>>} RegimeStrategyConfig
 */

// Keep the public rule objects limited to the primitive validator's contract.
const ruleKeys = ['type', 'min', 'max', 'integer', 'allowZero', 'exclusiveMin', 'enum'];

/** @param {readonly RegimeFieldDefinition[]} fields */
export function deriveRegimeSchema(fields) {
  const defaults = Object.fromEntries(fields.map(field => [field.key, field.default]));
  const rules = Object.fromEntries(fields.map(field => [
    field.key,
    Object.fromEntries(ruleKeys.filter(key => Object.hasOwn(field, key)).map(key => [key, field[key]])),
  ]));
  return { defaults, rules };
}

const schema = deriveRegimeSchema(REGIME_FIELDS);
export const REGIME_DEFAULTS = /** @type {RegimeDefaults} */ (schema.defaults);
export const REGIME_FIELD_RULES = schema.rules;

/**
 * Canonical operator-facing label for an entry mode value.
 * @param {string | null | undefined} mode
 * @returns {string}
 */
export function entryModeLabel(mode) {
  return mode === 'ladder' ? ENTRY_MODE_LABELS.ladder : ENTRY_MODE_LABELS.reactive;
}

const LADDER_SIZE_MODE_FIELD = REGIME_FIELDS.find(field => field.key === 'ladderSizeMode');
/** @type {Record<string, string>} */
const LADDER_SIZE_MODE_OPTION_LABELS = LADDER_SIZE_MODE_FIELD && 'optionLabels' in LADDER_SIZE_MODE_FIELD
  ? LADDER_SIZE_MODE_FIELD.optionLabels
  : {};

/**
 * Human-readable short label for a `ladderSizeMode` enum value, derived from
 * the shared `optionLabels` map (e.g. `fibonacci` -> `Fibonacci`).
 * @param {string | null | undefined} mode
 * @returns {string}
 */
export function ladderSizeModeLabel(mode) {
  if (typeof mode === 'string' && Object.hasOwn(LADDER_SIZE_MODE_OPTION_LABELS, mode)) {
    return LADDER_SIZE_MODE_OPTION_LABELS[mode].replace(/\s*\([^)]*\)$/, '');
  }
  return String(mode ?? '');
}

export const PRESET_FIELDS = REGIME_FIELDS.filter(field => 'preset' in field)
  .sort((a, b) => a.preset.order - b.preset.order);
const PRESET_KEYS = PRESET_FIELDS.map(field => field.key);

/** Whether a fund value equals a preset value, with the tolerance level detection uses. */
export function presetValueMatches(key, value, presetValue) {
  return Math.abs(value - presetValue) < 0.01 || (key.endsWith('Ms') && value === presetValue);
}

/**
 * Whether a regime save payload moves the aggressiveness level label or any
 * preset value off the fund's current config (using `presetValueMatches` tolerance).
 * @param {Record<string, any> | null | undefined} current
 * @param {Record<string, any> | null | undefined} save
 * @returns {boolean}
 */
function changesAggressiveness(current, save) {
  if (!save) return false;
  if (Object.hasOwn(save, 'aggressiveness') && save.aggressiveness !== current?.aggressiveness) return true;
  return PRESET_KEYS.some((key) => {
    if (!Object.hasOwn(save, key)) return false;
    const before = current?.[key] ?? REGIME_DEFAULTS[key];
    return typeof before !== 'number' || typeof save[key] !== 'number' || !presetValueMatches(key, save[key], before);
  });
}

/**
 * Whether saving `save` over `current` will implicitly turn Auto-follow off.
 * An explicit `aggressivenessAutoFollow` in `save` is never overridden to false.
 * @param {Record<string, any> | null | undefined} current
 * @param {Record<string, any> | null | undefined} save
 * @returns {boolean}
 */
export function willSaveDisableAutoFollow(current, save) {
  if (!save || Object.hasOwn(save, 'aggressivenessAutoFollow')) return false;
  return current?.aggressivenessAutoFollow === true && changesAggressiveness(current, save);
}

/**
 * The aggressiveness level whose preset values the config currently matches,
 * or null for a customized fund. Values match within 0.01, and a `*Ms` key
 * also matches when exactly equal. When the config lacks any preset key there is no value match
 * to make, so only a stored known level is returned.
 * @param {Record<string, any>} config
 * @param {Record<string, Record<string, number>>} presets keyed by level
 * @returns {string | null}
 */
export function detectPresetLevel(config, presets) {
  const keys = Object.keys(presets.conservative || {});
  if (!keys.length || !keys.every(key => config[key] !== undefined)) {
    return AGGRESSIVENESS_LEVELS.includes(config.aggressiveness) ? config.aggressiveness : null;
  }
  return AGGRESSIVENESS_LEVELS.find(level => Object.entries(presets[level] || {}).every(
    ([key, value]) => presetValueMatches(key, config[key], value)
  )) || null;
}
