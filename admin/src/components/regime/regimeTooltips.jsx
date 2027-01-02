import { ENTRY_MODE_LABELS } from '../../../../shared/regime-fields.mjs'

export const CONFIG_TOOLTIPS = {
  baseSize: 'Base quote-currency amount per single buy order (in a ladder it sets how many rungs the budget is split into). In Auto mode, base size adjusts using completed cycles and fund equity. Live trading only, and only while no other fund on this exchange uses the same quote currency.',
  kFactor: 'ATR multiplier controlling trigger sensitivity. Lower = more frequent trades on smaller moves. Higher = fewer trades, only on larger price swings',
  minInterval: 'Minimum wait time between consecutive buy orders to prevent over-trading during rapid price movement',
  maxInterval: 'Maximum time before placing another buy, even without a strong trigger signal',
  tpRange: 'Take-profit range above cost basis for the smallest bodies. Larger bodies multiply the range. Manual and recovery targets ignore it. In Auto mode, the range adjusts using completed take-profit sales and streaming volatility samples.',
  entryOffset: 'Basis points below the current best bid for limit buy entry. Higher values target a deeper discount but may fill less often',
  cautionScale: 'Scales down order size during high-volatility regimes. Lower values = more cautious sizing when markets are volatile. Ladders are not resized.',
  trendScale: 'Size multiplier for buys while the micro regime is TREND (strong up or down moves). 0 = no buys in TREND. Ladders are not resized.',
  maxCycleBuys: 'Maximum buy orders in a single accumulation cycle before the bot waits for a take-profit to close the cycle. With Cycle Reset above 0, the count also resets after that many hours at the limit, if no other cap or pause is blocking buys',
  minimumBuy: 'Minimum quote-currency amount bought per interval at market price when limit bids fall short. Paused while a ladder is in use.',
  dailyBuyLimit: 'Maximum quote-currency amount that can be bought in any 24 hours and still be held. Room frees up when a buy sells. Ladder buys count toward it, but a ladder is not stopped by it (0 = off).',
}

// Tooltip descriptions for the regime/entry status panels
export const REGIME_TOOLTIPS = {
  micro: (
    <>
      <div className="font-semibold text-gray-200 mb-1">Micro Regime</div>
      <div className="mb-1">Short-term market state derived from 1m ATR, realized volatility vs baseline, and VWAP distance.</div>
      <div><span className="text-green-400">HARVEST</span>: calm / mean-reverting → uses Harvest Scale (default 1.0x). The <em>most aggressive</em> buy/sell cycling mode — &quot;harvest&quot; refers to harvesting micro cycles, NOT selling out.</div>
      <div><span className="text-yellow-400">CAUTION</span>: volatility expanding → sizing scaled by Caution Scale, take-profit widened by Caution TP Multiplier.</div>
      <div><span className="text-red-400">TREND</span>: strong directional move → entries blocked unless <code>Trend Scale &gt; 0</code>.</div>
    </>
  ),
  macro: (
    <>
      <div className="font-semibold text-gray-200 mb-1">Macro Regime</div>
      <div className="mb-1">Macro Regime uses 21h, 50h, and 200h hourly EMAs and a 20-day daily EMA. Long-Term Bias compares the current price with months or years of daily candle history.</div>
      <div><span className="text-blue-400">ACCUMULATION</span>: price stacked below EMAs. Defaults to 1.3x size, tighter TP, and a smaller offset.</div>
      <div><span className="text-gray-400">RANGING</span>: neutral → no modulation (1.0x / 1.0x / 1.0x).</div>
      <div><span className="text-green-400">MARKUP</span>: confirmed uptrend. Defaults to 0.7x size, wider TP, and a wider offset.</div>
      <div><span className="text-red-400">DECLINE</span>: confirmed downtrend. Defaults to 0.4x size, tighter TP, and a wider offset.</div>
      <div className="mt-1">Each fund can configure size, TP, and offset for Accumulation, Markup, and Decline. A size multiplier of 0 pauses new automatic entries.</div>
    </>
  ),
  entryStatus: (
    <>
      <div className="font-semibold text-gray-200 mb-1">Entry Status</div>
      <div>Gates that must pass for the bot to place a buy order. <strong>Buys blocked</strong> names the first one refusing right now:</div>
      <div className="mt-1">• <strong>Gate</strong>: Ready, Buys blocked: (reason), Safe mode, API access denied, Stopped or Engine offline</div>
      <div>• <strong>Regime</strong>: in TREND, single orders continue at Trend Scale × base size (ladders are not resized); a Trend Scale of 0 blocks all entries</div>
      <div>• <strong>Macro</strong>: applies the active mode’s sizing, take-profit, and entry-offset settings. A size multiplier of 0 pauses new automatic entries.</div>
      <div className="mt-1"><strong>Celestial bodies</strong> share one cap across all tiers. At the cap, new buy fills merge into an existing body, using the closest take-profit price when available.</div>
    </>
  ),
  entryMode: (
    <>
      <div className="font-semibold text-gray-200 mb-1">Entry Mode</div>
      <div><span className="text-gray-300">{ENTRY_MODE_LABELS.reactive}</span>: single buy order placed when the ATR trigger fires. Best for low-volatility / mean-reverting conditions.</div>
      <div className="mt-1"><span className="text-indigo-400">{ENTRY_MODE_LABELS.ladder}</span>: multiple pre-positioned buy orders descending from current price. {ENTRY_MODE_LABELS.reactive} mode can switch to {ENTRY_MODE_LABELS.ladder} only when Auto-Switch on Vol is enabled (off by default) and realized volatility reaches the configured multiple of its baseline (default 2.0x).</div>
    </>
  ),
}

export const RECOMMENDED_AGGRESSIVENESS_TOOLTIP = (
  <>
    <div className="font-semibold text-gray-200 mb-1">Recommended Aggressiveness</div>
    <div className="mb-1">The level follows the long-term trend from daily closes. Three signals each count one vote: price above its 200-day average, the 50-day above the 200-day, and the 200-day rising.</div>
    <div>• <strong>Down:</strong> moves to the lower level on the first daily close.</div>
    <div>• <strong>Up:</strong> moves one level after 7 closes in a row point higher.</div>
    <div>• While the trend is not fully up, high cash use can lower the level one step.</div>
    <div className="mt-1"><strong>Auto-follow Recommendation</strong> applies the level for you. Changing the level by hand turns it off.</div>
    <div className="mt-1"><strong>Cash Pacing</strong> makes buys smaller, then less frequent, as cash runs low. Aggressive and Maximum are never slowed, even in a downtrend, and no level is slowed in an uptrend.</div>
    <div className="mt-1">The depression score is shown for information only. It no longer changes the level.</div>
  </>
)
