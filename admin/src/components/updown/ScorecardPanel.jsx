import { memo } from 'react'
import { Target, TrendingUp, TrendingDown, Minus } from '../icons'
import { TF_ORDER } from '../../utils/timeframes.mjs'
import { INDICATORS, INDICATOR_LABELS } from '../../../../shared/indicator-config.mjs'
import { formatUsd } from '../../utils/format.mjs'
import InfoTooltip from '../ui/InfoTooltip'
import ResetBookButton from './ResetBookButton'

const WINDOW_ORDER = ['1m', '5m', '15m', '1h']

// Keys are the signal engine's `source` values; `unknown` is rounds opened before it was recorded.
const SETUP_LABELS = { composite: 'Composite', 'composite-hold': 'Composite hold', 'flush-setup': 'Flush setup', unknown: 'Unknown setup' }

function accuracyColor(accuracy) {
  if (accuracy == null) return 'text-gray-400'
  if (accuracy >= 60) return 'text-green-400'
  if (accuracy >= 50) return 'text-yellow-400'
  return 'text-red-400'
}

function accuracyBg(accuracy) {
  if (accuracy == null) return 'bg-gray-700'
  if (accuracy >= 60) return 'bg-green-500'
  if (accuracy >= 50) return 'bg-yellow-500'
  return 'bg-red-500'
}

function AccuracyBar({ accuracy, label, detail }) {
  const pct = accuracy ?? 0
  return (
    <div className="flex items-center gap-1.5 text-xs">
      <span className="w-16 text-gray-400 truncate">{label}</span>
      <div className="min-w-8 flex-1 bg-gray-700 rounded-full h-1.5">
        <div
          className={`${accuracyBg(accuracy)} h-1.5 rounded-full transition-all`}
          style={{ width: `${Math.max(0, Math.min(100, pct))}%` }}
        />
      </div>
      <span className={`shrink-0 text-right font-mono tabular-nums ${accuracyColor(accuracy)}`}>
        {accuracy != null ? `${accuracy.toFixed(0)}%` : '---'}
      </span>
      {detail && <span className="shrink-0 text-right text-gray-400 whitespace-nowrap font-mono tabular-nums">{detail}</span>}
    </div>
  )
}

function ScorecardPanel({ scorecard, perp: perpOverride, onPerpReset }) {
  if (!scorecard) {
    return (
      <div className="bg-gray-800 rounded-lg p-4 border border-gray-700">
        <div className="flex items-center gap-2 mb-3">
          <Target size={16} className="text-purple-400" />
          <h2 className="text-sm font-semibold">Prediction Scorecard</h2>
        </div>
        <div className="text-xs text-gray-400">Waiting for predictions...</div>
      </div>
    )
  }

  const { overall, overallPerp, byWindow, byTimeframe, byIndicator, totalPredictions, totalEvaluated, ringPredictions, totalSkipped, contractAware, primaryWindows, perp: scorecardPerp } = scorecard
  const perp = perpOverride || scorecardPerp
  const primarySet = new Set(primaryWindows || ['1m', '5m'])

  const StreakIcon = overall?.streak > 0 ? TrendingUp : overall?.streak < 0 ? TrendingDown : Minus
  const streakColor = overall?.streak > 0 ? 'text-green-400' : overall?.streak < 0 ? 'text-red-400' : 'text-gray-400'
  const pnlColor = (n) => n > 0 ? 'text-green-400' : n < 0 ? 'text-red-400' : 'text-gray-300'
  const scoreUsd = (n) => formatUsd(n, { decimals: Math.abs(n) >= 1000 ? 0 : 2 })

  return (
    <div className="bg-gray-800 rounded-lg p-4 border border-gray-700">
      {/* Header */}
      <div className="flex items-center gap-2 mb-3">
        <Target size={16} className="text-purple-400" />
        <h2 className="text-sm font-semibold">Prediction Scorecard</h2>
      </div>

      {/* Perp long paper book — 0.01 BTC per contract, flatten on Close */}
      <div className="mb-4">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
          <span className="text-2xs uppercase tracking-wide text-gray-400">
            {perp?.hasLegacyRealizedPnl ? 'Perp P&L includes pre-cost history' : 'Perp paper P&L after modeled costs'}
          </span>
          {perp?.hasLegacyRealizedPnl && <ResetBookButton book="perp" name="perp" pnl={perp.totalPnl} onReset={onPerpReset} />}
          {perp?.contracts > 0 && (
            <span className="text-2xs font-mono text-teal-400">{perp.contracts} open @ {scoreUsd(perp.avgEntry)}</span>
          )}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 mb-1">
          <span className={`text-2xl font-bold font-mono ${pnlColor(perp?.totalPnl ?? 0)}`}>
            {scoreUsd(perp?.totalPnl ?? 0)}
          </span>
          <span className="inline-flex flex-wrap items-center gap-x-1.5 text-xs text-gray-400">
            <span className="whitespace-nowrap font-mono tabular-nums">{scoreUsd(perp?.realizedPnl ?? 0)} Realized</span>
            {perp?.contracts > 0 && (perp.markAvailable === false
              ? <span className="whitespace-nowrap">mark unavailable</span>
              : <span className={`whitespace-nowrap font-mono tabular-nums ${pnlColor(perp.unrealizedPnl)}`}>{scoreUsd(perp.unrealizedPnl)} Unrealized</span>)}
            <InfoTooltip tip="Closed rounds plus estimated net proceeds on open lots" label="About realized and unrealized P&L" className="ml-0" />
          </span>
        </div>
        <div className="flex justify-between text-xs text-gray-400">
          <span>{perp?.rounds ?? 0} rounds</span>
          <span className="text-green-400">{perp?.wins ?? 0}W</span>
          <span className="text-red-400">{perp?.losses ?? 0}L</span>
          <span>{perp?.winRate != null ? `${perp.winRate.toFixed(0)}%` : '---'}</span>
        </div>
        {(perp?.avgWin !== 0 || perp?.avgLoss !== 0) && (
          <div className="flex justify-between text-xs text-gray-400 mt-0.5">
            <span>Avg win: <span className="text-green-400 font-mono">{scoreUsd(perp.avgWin)}</span></span>
            <span>Avg loss: <span className="text-red-400 font-mono">{scoreUsd(perp.avgLoss)}</span></span>
          </div>
        )}
        {Object.entries(perp?.bySource ?? {}).map(([source, tally]) => (
          <div key={source} data-testid={`setup-${source}`} className="flex justify-between gap-x-2 text-xs text-gray-400 mt-0.5">
            <span>{SETUP_LABELS[source] ?? source}</span>
            <span>
              {tally.rounds} rounds · {tally.wins}W · <span className={`font-mono ${pnlColor(tally.net)}`}>{scoreUsd(tally.net)}</span>
            </span>
          </div>
        ))}
      </div>

      {/* Directional accuracy of UP calls */}
      <div className="mb-4">
        <div className="flex items-center justify-between mb-1">
          <span className="text-2xs uppercase tracking-wide text-gray-400">UP precision (options)</span>
          <div className="flex items-center gap-1">
            <StreakIcon size={14} className={streakColor} />
            <span className={`text-xs font-mono tabular-nums ${streakColor}`}>
              {overall?.streak > 0 ? `+${overall.streak}` : overall?.streak ?? 0}
            </span>
            {overall?.streakWindow && (
              <>
                <span className="text-2xs text-gray-400">{overall.streakWindow}</span>
                <InfoTooltip tip={`Streak of ${overall.streakWindow} outcomes`} label="About outcome streak" className="ml-0" />
              </>
            )}
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 mb-1">
          <span className={`text-xl font-bold font-mono tabular-nums ${accuracyColor(overall?.accuracy)}`}>
            {overall?.accuracy != null ? `${overall.accuracy.toFixed(1)}%` : '---'}
          </span>
          {overallPerp?.accuracy != null && (
            <span className="inline-flex items-center gap-1 text-xs text-gray-400 whitespace-nowrap">
              <span>Perp directional</span>
              <span className={`text-sm font-mono tabular-nums ${accuracyColor(overallPerp.accuracy)}`}>
                {overallPerp.accuracy.toFixed(1)}%
              </span>
              <InfoTooltip tip="Perp flips: no-move is a scratch, not a loss" label="About perp directional accuracy" className="ml-0" />
            </span>
          )}
        </div>
        <div className="w-full bg-gray-700 rounded-full h-2 mb-1">
          <div
            className={`${accuracyBg(overall?.accuracy)} h-2 rounded-full transition-all`}
            style={{ width: `${Math.max(0, Math.min(100, overall?.accuracy ?? 0))}%` }}
          />
        </div>
        <div className="flex justify-between text-xs text-gray-400">
          <span className="inline-flex items-center gap-0.5">
            <span>{totalEvaluated} outcomes{ringPredictions != null && ` / ${ringPredictions} entries`}</span>
            <InfoTooltip tip="Recent outcome buffer only. Each entry is evaluated at 1m, 5m, 15m, and 1h windows" label="About evaluated outcomes" className="ml-0.5" />
          </span>
          <span className="text-green-400">{overall?.correct ?? 0}W</span>
          <span className="text-red-400">{overall?.incorrect ?? 0}L</span>
        </div>
        <div className="flex justify-between text-xs text-gray-400 mt-1">
          <span className="inline-flex items-center gap-0.5">
            <span>{totalPredictions} UP calls (7d+)</span>
            <InfoTooltip tip="Last 7 daily journals plus this session" label="About 7-day UP call count" className="ml-0.5" />
          </span>
          <span className="inline-flex items-center gap-0.5">
            <span>{totalSkipped} skip (7d+)</span>
            <InfoTooltip tip="Last 7 daily journals plus this session" label="About 7-day skipped count" className="ml-0.5" />
          </span>
        </div>
        {(overall?.avgCorrectBps > 0 || overall?.avgIncorrectBps > 0) && (
          <div className="flex justify-between text-xs text-gray-400 mt-0.5">
            <span>Avg win: <span className="text-green-400 font-mono tabular-nums">{overall.avgCorrectBps.toFixed(1)} bps</span></span>
            <span>Avg loss: <span className="text-red-400 font-mono tabular-nums">{overall.avgIncorrectBps.toFixed(1)} bps</span></span>
          </div>
        )}
      </div>

      {/* Contract Accuracy */}
      {contractAware && (
        <div className="mb-4 bg-gray-900 rounded-lg p-2.5">
          <div className="text-xs text-gray-400 mb-1 font-medium">Contract-expiry Accuracy</div>
          <div className="flex items-center justify-between">
            <span className={`text-lg font-bold font-mono ${accuracyColor(contractAware.accuracy)}`}>
              {contractAware.accuracy.toFixed(1)}%
            </span>
            <span className="text-xs text-gray-400">
              <span className="text-green-400">{contractAware.wins}W</span>
              {' / '}
              <span className="text-red-400">{contractAware.losses}L</span>
              {' / '}
              {contractAware.total} total
            </span>
          </div>
        </div>
      )}

      {/* Window Accuracy */}
      {totalEvaluated > 0 && (
        <div className="mb-4">
          <div className="text-xs text-gray-400 mb-1.5 font-medium">By Window <span className="font-normal text-gray-400">(* 1m/5m tick-to-tick)</span></div>
          <div className="space-y-1">
            {WINDOW_ORDER.map(w => {
              const data = byWindow?.[w]
              const isPrimary = primarySet.has(w)
              const perpDetail = data?.perpTotal > 0 ? ` · Perp ${data.perpCorrect}/${data.perpTotal}` : ''
              return (
                <div key={w}>
                  <AccuracyBar
                    label={isPrimary ? `${w}*` : w}
                    accuracy={data?.accuracy}
                    detail={data?.total > 0 ? `${data.correct}/${data.total}${perpDetail}` : null}
                  />
                  {data?.baseline != null && (
                    <div className="flex items-center justify-end gap-0.5 text-2xs text-gray-400">
                      <span>
                        UP {data.accuracy != null ? `${data.accuracy.toFixed(0)}%` : '---'} vs base {data.baseline.toFixed(0)}% · {data.total} {data.total === 1 ? 'entry' : 'entries'}
                      </span>
                      <InfoTooltip tip="Base: how often any sample rose past the same floor, UP call or not" label={`About ${w} base rate`} className="ml-0.5" />
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      )}

      {/* Timeframe Accuracy */}
      {totalEvaluated > 0 && (
        <div className="mb-4">
          <div className="text-xs text-gray-400 mb-1.5 font-medium">By Timeframe</div>
          <div className="grid grid-cols-3 sm:grid-cols-4 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-6 gap-1">
            {TF_ORDER.filter(tf => byTimeframe?.[tf]).map(tf => {
              const data = byTimeframe[tf]
              return (
                <div
                  key={tf}
                  className={`text-center p-1 rounded text-xs ${
                    data?.accuracy == null ? 'bg-gray-700/50 text-gray-400'
                    : data.accuracy >= 60 ? 'bg-green-900/40 text-green-400'
                    : data.accuracy >= 50 ? 'bg-yellow-900/40 text-yellow-400'
                    : 'bg-red-900/40 text-red-400'
                  }`}
                >
                  <div className="font-medium">{tf}</div>
                  <div className="font-mono text-2xs">
                    {data?.accuracy != null ? `${data.accuracy.toFixed(0)}%` : '---'}
                  </div>
                  <div className="text-2xs text-gray-400">n={data?.predictions ?? 0}</div>
                </div>
              )
            })}
          </div>
        </div>
      )}

      {/* Indicator Accuracy */}
      {totalEvaluated > 0 && (
        <div className="mb-4">
          <div className="text-xs text-gray-400 mb-1.5 font-medium">By Indicator <span className="text-gray-400 font-normal">(UP calls, strength-weighted)</span></div>
          <div className="space-y-1">
            {INDICATORS.map(key => {
              const label = INDICATOR_LABELS[key] ?? key
              const data = byIndicator?.[key]
              return (
                <AccuracyBar
                  key={key}
                  label={label}
                  accuracy={data?.accuracy}
                  detail={data?.predictions > 0 ? `n=${data.predictions}` : null}
                />
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}

export default memo(ScorecardPanel)
