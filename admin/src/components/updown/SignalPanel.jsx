import { formatDateTime } from '../../utils/format.mjs'
import { memo, useState, useEffect, useMemo } from 'react'
import { Signal, Minus } from '../icons'
import ScrollableTableRegion from '../ui/ScrollableTableRegion'
import { signalBadgeColors, getSignalIcon, resolveDisplayAction, compactHistoryActions } from '../../constants/signals'

function ConfidenceBar({ value }) {
  const pct = Math.max(0, Math.min(100, (value ?? 0) * 100))
  const color = pct >= 70 ? 'bg-green-500' : pct >= 40 ? 'bg-yellow-500' : 'bg-gray-500'
  return (
    <div className="bg-gray-700 rounded-full h-2">
      <div className={`${color} h-2 rounded-full transition-all`} style={{ width: `${pct}%` }} />
    </div>
  )
}

function SignalPanel({ signal, signalHistory, indicators, position }) {
  // Keep newly emitted signals visible while the next status payload catches up.
  const [liveSignals, setLiveSignals] = useState([])

  const latestLoaded = useMemo(() => {
    const loaded = Array.isArray(signalHistory) ? signalHistory : []
    return loaded.reduce((latest, entry) => {
      const ts = Number(entry?.timestamp) || 0
      return !latest || ts >= (Number(latest.timestamp) || 0) ? entry : latest
    }, null)
  }, [signalHistory])

  useEffect(() => {
    if (!signal?.timestamp) return
    if (signal.type === 'NO_TRADE_ZONE' && !signal.filled) return
    setLiveSignals(prev => {
      if (prev.some(h => h.timestamp === signal.timestamp)) return prev
      // Compare against whichever known entry (live buffer or loaded status)
      // is more recent so repeated non-fill signals (e.g. HOLD) cannot grow
      // liveSignals, while a fresh HOLD after a loaded OPEN/CLOSE still lands.
      const prevTop = prev[0] ?? null
      const latestKnown = prevTop && (!latestLoaded || (Number(prevTop.timestamp) || 0) >= (Number(latestLoaded.timestamp) || 0))
        ? prevTop
        : latestLoaded
      if (!signal.filled && signal.action && latestKnown?.action === signal.action) return prev
      return [signal, ...prev].slice(0, 50)
    })
  }, [signal, latestLoaded])

  const labeledHistory = useMemo(() => {
    const loaded = Array.isArray(signalHistory) ? signalHistory : []
    const loadedStamps = new Set(loaded.map(h => h.timestamp))
    const merged = [...liveSignals.filter(h => !loadedStamps.has(h.timestamp)), ...loaded]
    return compactHistoryActions(merged).reverse().slice(0, 50)
  }, [liveSignals, signalHistory])

  // Show loading state until live indicators arrive to avoid displaying stale signals
  const liveReady = !!indicators?.type || !!indicators?.timeframes
  const type = liveReady ? (indicators?.type || signal?.type || 'NEUTRAL') : null
  const liveScore = liveReady ? indicators?.score ?? signal?.score : null
  const liveConfidence = indicators?.confidence ?? signal?.confidence
  const { action, fromManualPosition } = resolveDisplayAction({ liveReady, type, indicators, signal, position })
  const colors = action ? (signalBadgeColors[action] || signalBadgeColors.HOLD) : 'bg-gray-500/10 border-gray-500/20 text-gray-400'
  const Icon = action ? getSignalIcon(action) : Minus

  return (
    <div className="bg-gray-800 rounded-lg p-4 border border-gray-700">
      <div className="flex items-center gap-2 mb-3">
        <Signal size={16} className="text-blue-400" />
        <h2 className="text-sm font-semibold">Signal</h2>
      </div>

      {/* Current Signal Badge */}
      <div className={`rounded-lg border p-3 mb-4 ${colors}`}>
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Icon size={18} />
            <span className="text-lg font-bold">{action || 'CALCULATING...'}</span>
            {fromManualPosition && (
              <span
                className="px-1.5 py-0.5 rounded-sm text-2xs font-medium bg-purple-900/50 text-purple-300 border border-purple-700/40 whitespace-nowrap"
                title="Action reflects your manual Perp Long Position tracker"
              >
                Tracker
              </span>
            )}
          </div>
          {type && liveConfidence != null && (
            <span className="text-xs font-mono whitespace-nowrap" title="Heuristic signal strength, not a calibrated win probability">
              Strength {(liveConfidence * 100).toFixed(0)}%
            </span>
          )}
        </div>
        {type && liveConfidence != null && (
          <div className="mt-2">
            <ConfidenceBar value={liveConfidence} />
          </div>
        )}
      </div>

      {/* Score */}
      {liveScore != null && (
        <div className="mb-4 text-xs text-gray-400">
          Composite score: <span className="font-mono text-white">{liveScore.toFixed(1)}</span>
        </div>
      )}

      {/* History Log */}
      {labeledHistory.length > 0 && (
        <div>
          <div className="text-xs text-gray-400 mb-1 font-medium">History</div>
          <ScrollableTableRegion overflow="y" aria-label="Signal history" className="max-h-48 space-y-1">
            {labeledHistory.map((h, i) => {
              const hAction = h.action || 'HOLD'
              const hColors = signalBadgeColors[hAction] || signalBadgeColors.HOLD
              return (
                <div key={h.timestamp || i} className="flex items-center justify-between gap-1.5 py-1 text-xs">
                  <span className="min-w-0 leading-tight text-gray-400">
                    {h.timestamp ? formatDateTime(h.timestamp, 'shortDateTimeSeconds') : '---'}
                  </span>
                  <span className={`shrink-0 px-1.5 py-0.5 rounded-sm text-xs ${hColors}`}>{hAction}</span>
                  {h.confidence != null && (
                    <span className="shrink-0 whitespace-nowrap text-gray-400 font-mono" title="Heuristic signal strength">S {(h.confidence * 100).toFixed(0)}%</span>
                  )}
                </div>
              )
            })}
          </ScrollableTableRegion>
        </div>
      )}
    </div>
  )
}

export default memo(SignalPanel)
