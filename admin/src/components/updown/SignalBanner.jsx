import { formatUsd, formatDuration } from '../../utils/format.mjs'
import { memo, useMemo } from 'react'
import { TrendingUp, TrendingDown, Minus, CircleDot, Clock } from '../icons'
import InfoTooltip from '../ui/InfoTooltip'
import StatusBadge from '../ui/StatusBadge'
import { resolveDisplayAction } from '../../constants/signals'
import { signedPrefix } from '../../utils/pnlFormat.mjs'

const CONFLUENCE_META = {
  selective: { tone: 'running', label: 'Selective' },
  moderate: { tone: 'draining', label: 'Moderate' },
  broad: { tone: 'closed', label: 'Broad' },
}

const getVolatilityMeta = (ratio) => {
  if (ratio > 1.5) return { tone: 'unreachable', label: 'High' }
  if (ratio < 0.7) return { tone: 'info', label: 'Low' }
  return { tone: 'muted', label: 'Normal' }
}

const BANNER_COLORS = {
  OPEN: 'bg-green-900/40 border-green-600/50',
  HOLD: 'bg-gray-800 border-gray-600/40',
  CLOSE: 'bg-red-900/40 border-red-600/50',
}

const LABEL_COLORS = {
  OPEN: 'text-green-300',
  HOLD: 'text-gray-400',
  CLOSE: 'text-red-300',
}

const CONFIDENCE_BAR_COLORS = {
  OPEN: 'bg-green-500',
  HOLD: 'bg-gray-500',
  CLOSE: 'bg-red-500',
}

const SIGNAL_ICONS = {
  OPEN: CircleDot,
  HOLD: Minus,
  CLOSE: TrendingDown,
}

const getHorizonArrow = (score) => {
  if (score > 20) return { icon: TrendingUp, label: 'text-green-400' }
  if (score < -20) return { icon: TrendingDown, label: 'text-red-400' }
  return { icon: Minus, label: 'text-gray-400' }
}

function SignalBanner({ signal, indicators, timeRemaining, position }) {
  // Show loading state until live indicators arrive to avoid displaying stale signals
  const liveReady = !!indicators?.type || !!indicators?.timeframes
  const type = liveReady ? (indicators?.type || signal?.type || 'NEUTRAL') : null
  const score = indicators?.score ?? signal?.score ?? 0
  const liveScore = liveReady ? (indicators?.score ?? signal?.score ?? null) : null
  const confidence = indicators?.confidence ?? signal?.confidence ?? 0
  const { action, fromManualPosition } = resolveDisplayAction({ liveReady, type, indicators, signal, position })
  const Icon = action ? (SIGNAL_ICONS[action] || Minus) : Clock

  const trendFilter = indicators?.trendFilter
  const volatility = indicators?.volatility
  const confluence = indicators?.confluence
  const dailySMA = indicators?.dailySMA
  const flushSetup = indicators?.flushSetup
  const compositeHold = indicators?.compositeHold

  const horizons = useMemo(() => {
    const tf = indicators?.timeframes
    if (!tf) return null
    const shortScore = (tf['1m']?.score || 0) * 0.3 + (tf['3m']?.score || 0) * 0.3 + (tf['5m']?.score || 0) * 0.4
    const midScore = (tf['10m']?.score || 0) * 0.2 + (tf['15m']?.score || 0) * 0.4 + (tf['30m']?.score || 0) * 0.4
    const longScore = (tf['1h']?.score || 0) * 0.3 + (tf['2h']?.score || 0) * 0.3 + (tf['4h']?.score || 0) * 0.25 + (tf['1d']?.score || 0) * 0.15
    return [
      { key: 'Short', score: shortScore },
      { key: 'Mid', score: midScore },
      { key: 'Long', score: longScore },
    ]
  }, [indicators?.timeframes])

  const actionLabel = action || 'CALCULATING...'
  const trendGate = indicators?.trendGate
  const confPct = Math.max(0, Math.min(100, confidence * 100))
  const bannerColor = action ? (BANNER_COLORS[action] || BANNER_COLORS.HOLD) : 'bg-gray-800 border-gray-600/40'
  const labelColor = action ? (LABEL_COLORS[action] || LABEL_COLORS.HOLD) : 'text-gray-400'
  const barColor = action ? (CONFIDENCE_BAR_COLORS[action] || CONFIDENCE_BAR_COLORS.HOLD) : 'bg-gray-600'

  const hasTime = Number.isFinite(timeRemaining) && timeRemaining > 0

  return (
    <div className={`rounded-lg border p-3 transition-colors duration-500 ${bannerColor}`}>
      <div className="flex items-center gap-4 flex-wrap">
        {/* Left: Signal + action label + confidence */}
        <div className="flex items-center gap-x-3 gap-y-1 flex-wrap min-w-0 max-w-full" title={liveReady ? `Composite score: ${score.toFixed(1)} — Action: ${actionLabel} — Engine: ${(type || 'LOADING').replace(/_/g, ' ')}` : undefined}>
          <Icon size={22} className={labelColor} />
          <span className={`text-lg font-bold whitespace-nowrap ${labelColor}`}>
            {actionLabel}
          </span>
          {fromManualPosition && (
            <StatusBadge
              tone="dryRun"
              appearance="soft"
              size="compact"
              className="text-2xs font-medium whitespace-nowrap"
              title="Action reflects your manual Perp Long Position tracker"
            >
              Tracker
            </StatusBadge>
          )}
          {liveReady && (
            <div className="flex items-center gap-2 min-w-0 max-w-full" title={`Heuristic signal strength: ${confPct.toFixed(0)}% — indicator agreement, not a calibrated probability`}>
              <div className="w-20 shrink-0 bg-gray-700 rounded-full h-2.5">
                <div
                  className={`${barColor} h-2.5 rounded-full transition-all duration-500`}
                  style={{ width: `${confPct}%` }}
                />
              </div>
              <span className="text-xs font-mono text-gray-300 whitespace-nowrap">Strength {confPct.toFixed(0)}%</span>
            </div>
          )}
          {liveScore != null && (
            <>
              <span aria-hidden="true" className="hidden sm:inline-block h-3.5 w-px bg-gray-700" />
              <div className="text-xs text-gray-400 whitespace-nowrap">
                Composite score: <span className="font-mono font-semibold text-white">{liveScore.toFixed(1)}</span>
              </div>
            </>
          )}
        </div>

        {/* Center: Horizon pills */}
        {horizons && (
          <div className="flex min-w-0 flex-wrap items-center gap-2 ml-auto">
            {horizons.map(h => {
              const { icon: HIcon, label: hColor } = getHorizonArrow(h.score)
              const desc = h.key === 'Short' ? 'Short-term outlook (1m/3m/5m weighted)'
                : h.key === 'Mid' ? 'Mid-term outlook (10m/15m/30m weighted)'
                : 'Long-term outlook (1h/2h/4h/1d weighted)'
              return (
                <div
                  key={h.key}
                  className="flex items-center gap-1 px-2 py-1 rounded-sm bg-gray-800/60 border border-gray-700/50"
                  title={`${desc} — Score: ${h.score.toFixed(1)}`}
                >
                  <span className="text-xs text-gray-400">{h.key}</span>
                  <HIcon size={12} className={hColor} />
                  <span className={`text-xs font-mono ${hColor}`}>{signedPrefix(h.score)}{h.score.toFixed(0)}</span>
                </div>
              )
            })}
          </div>
        )}

        {/* Flush-reversal setup (1m flush vs prior daily close) */}
        {flushSetup?.phase === 'armed' && (
          <StatusBadge
            tone="warning"
            appearance="soft"
            size="default"
            className="py-1 font-bold whitespace-nowrap"
            title={`1m flushed ${flushSetup.armedMetrics?.dropPct ?? '?'}% to a fresh 24h low, ${flushSetup.armedMetrics?.belowDailyPct ?? '?'}% under the prior daily close (1m RSI ${flushSetup.armedMetrics?.rsi ?? '?'}). Waiting for a bounce off ${formatUsd(flushSetup.flushLow)} to confirm the turn.`}
          >
            FLUSH ARMED
          </StatusBadge>
        )}
        {flushSetup?.phase === 'active' && (
          <StatusBadge
            tone="running"
            appearance="soft"
            size="default"
            className="py-1 font-bold whitespace-nowrap"
            title={`Dip buy confirmed off the ${formatUsd(flushSetup.flushLow)} flush low. Entry ${formatUsd(flushSetup.entryPrice)}, take profit ${formatUsd(flushSetup.targetPrice)}, stop ${formatUsd(flushSetup.stopPrice)}. Unproven: replays of past prices have not shown it makes money after costs.`}
          >
            DIP BUY {formatUsd(flushSetup.entryPrice)} → {formatUsd(flushSetup.targetPrice)} · UNPROVEN
          </StatusBadge>
        )}

        {/* Composite long held through a score fade until its exit */}
        {compositeHold && indicators?.source !== 'flush-setup' && (
          <StatusBadge
            tone="muted"
            appearance="soft"
            size="default"
            className="py-1 font-bold whitespace-nowrap"
            title={`Long opened near ${formatUsd(compositeHold.entryPrice)}. It stays open through score fades and closes at ${formatUsd(compositeHold.targetPrice)}, on a SELL signal, or 48 hours after it opened. There is no stop loss.`}
          >
            HOLDING → {formatUsd(compositeHold.targetPrice)}
          </StatusBadge>
        )}

        {/* Confluence pill */}
        {confluence && (() => {
          const meta = CONFLUENCE_META[confluence.quality] ?? CONFLUENCE_META.broad
          const tfLabel = confluence.agreeing <= 5 ? `${confluence.agreeing} TF` : confluence.agreeing === 6 ? '6 TF' : '7+ TF'
          return (
            <StatusBadge
              tone={meta.tone}
              appearance="soft"
              size="default"
              className="py-1 font-bold whitespace-nowrap"
              title={`Confluence: ${confluence.agreeing} of ${confluence.totalDirectional} directional timeframes agree — ${confluence.quality} (fewer agreeing = higher quality signal)`}
            >
              {tfLabel} · {meta.label}
            </StatusBadge>
          )
        })()}

        {/* Trend bias pill */}
        {trendFilter?.trendBias && trendFilter.trendBias !== 'neutral' && (
          <StatusBadge
            tone={trendFilter.trendBias === 'bullish' ? 'running' : 'closed'}
            appearance="soft"
            size="default"
            className="py-1 font-bold whitespace-nowrap"
            title={`Trend: EMA(50) ${trendFilter.trendBias === 'bullish' ? '>' : '<'} EMA(200) on 1h candles — counter-trend signals dampened`}
          >
            {trendFilter.trendBias === 'bullish' ? 'BULL' : 'BEAR'}
          </StatusBadge>
        )}
        {trendFilter?.trendBias === 'neutral' && (
          <StatusBadge
            tone="muted"
            appearance="soft"
            size="default"
            className="py-1 font-bold whitespace-nowrap"
            title="Trend: EMA(50) ≈ EMA(200) on 1h candles — no trend bias applied"
          >
            FLAT
          </StatusBadge>
        )}
        {trendGate && !trendGate.open && (
          <StatusBadge
            tone="draining"
            appearance="soft"
            size="default"
            className="py-1 font-bold whitespace-nowrap"
            title={`Long gate closed (${trendGate.reason}) — 15m/1h tape is bearish, no new UP entries`}
          >
            GATE CLOSED
          </StatusBadge>
        )}

        {/* Daily SMA trend pill */}
        {dailySMA?.sma200 > 0 && (() => {
          const crossLabel = dailySMA.goldenCross ? 'Golden Cross' : dailySMA.deathCross ? 'Death Cross' : 'Daily SMA'
          const crossHeading = dailySMA.goldenCross
            ? 'Golden Cross (50-day above 200-day SMA)'
            : dailySMA.deathCross
              ? 'Death Cross (50-day below 200-day SMA)'
              : 'Daily SMA trend (no cross)'
          const priceDistance = dailySMA.priceVsSMA200 != null
            ? `${signedPrefix(dailySMA.priceVsSMA200)}${dailySMA.priceVsSMA200.toFixed(1)}%`
            : '---'
          const smaTip = (
            <div className="space-y-1">
              <div className="font-semibold text-white">{crossHeading}</div>
              <div className="font-mono text-2xs text-gray-300">
                SMA 50: {formatUsd(dailySMA.sma50, { decimals: 0 })} · SMA 100: {formatUsd(dailySMA.sma100, { decimals: 0 })} · SMA 200: {formatUsd(dailySMA.sma200, { decimals: 0 })}
              </div>
              <div className={`font-medium ${dailySMA.priceVsSMA200 >= 0 ? 'text-emerald-400' : 'text-red-400'}`}>
                Price vs SMA 200: {priceDistance}
              </div>
            </div>
          )
          return (
            <div className="inline-flex items-center gap-1">
              <StatusBadge
                tone={dailySMA.trend === 'bullish' ? 'running' : dailySMA.trend === 'bearish' ? 'closed' : 'muted'}
                appearance="soft"
                size="default"
                className="py-1 font-medium whitespace-nowrap"
              >
                {crossLabel}
                <span className="ml-1 font-mono tabular-nums text-2xs">{priceDistance}</span>
              </StatusBadge>
              <InfoTooltip
                tip={smaTip}
                label={`${crossLabel} details`}
                width="w-80"
                className="ml-0"
              />
            </div>
          )
        })()}

        {/* Volatility regime pill */}
        {volatility?.ratio != null && (() => {
          const meta = getVolatilityMeta(volatility.ratio)
          return (
            <StatusBadge
              tone={meta.tone}
              appearance="soft"
              size="default"
              className="py-1 font-mono whitespace-nowrap"
              title={`Volatility: ATR / baseline = ${volatility.ratio.toFixed(2)}x — ${volatility.ratio > 1.5 ? 'High vol: tighter signal thresholds' : volatility.ratio < 0.7 ? 'Low vol: wider signal thresholds' : 'Normal volatility'}`}
            >
              {volatility.ratio.toFixed(1)}x {meta.label}
            </StatusBadge>
          )
        })()}

        {/* Right: Time remaining */}
        {hasTime && (
          <div className="flex items-center gap-1.5 ml-auto text-gray-400" title="Time remaining until contract expiry">
            <Clock size={14} />
            <span className="text-sm font-mono">{formatDuration(timeRemaining, 'clock')}</span>
          </div>
        )}
      </div>
    </div>
  )
}

export default memo(SignalBanner)
