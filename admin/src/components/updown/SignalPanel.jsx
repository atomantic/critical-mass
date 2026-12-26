import { formatDateTime } from '../../utils/format.mjs'
import { memo, useState, useEffect, useMemo } from 'react'
import { Clock } from '../icons'
import InfoTooltip from '../ui/InfoTooltip'
import ScrollableTableRegion from '../ui/ScrollableTableRegion'
import { signalBadgeColors, compactHistoryActions } from '../../constants/signals'

function SignalPanel({ signal, signalHistory }) {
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

  return (
    <div className="bg-gray-800 rounded-lg p-4 border border-gray-700">
      <div className="flex items-center gap-2 mb-3">
        <Clock size={16} className="text-gray-400" />
        <h2 className="text-sm font-semibold">Signal History</h2>
      </div>

      {labeledHistory.length > 0 ? (
        <ScrollableTableRegion overflow="y" aria-label="Signal history" className="max-h-48 space-y-1.5">
          {labeledHistory.map((h, i) => {
            const hAction = h.action || 'HOLD'
            const hColors = signalBadgeColors[hAction] || signalBadgeColors.HOLD
            return (
              <div key={h.timestamp || i} className="flex items-center justify-between gap-2 rounded bg-gray-900/50 px-2.5 py-1.5 text-xs">
                <span className="min-w-0 leading-tight text-gray-400">
                  {h.timestamp ? formatDateTime(h.timestamp, 'shortDateTimeSeconds') : '---'}
                </span>
                <div className="flex items-center gap-2 shrink-0">
                  <span className={`px-1.5 py-0.5 rounded-sm text-xs ${hColors}`}>{hAction}</span>
                  {h.confidence != null && (
                    <span className="inline-flex items-center gap-0.5 whitespace-nowrap text-gray-300 font-mono tabular-nums">
                      <span>Strength {(h.confidence * 100).toFixed(0)}%</span>
                      <InfoTooltip
                        tip="Heuristic signal strength — indicator agreement, not a calibrated probability."
                        label="Signal strength info"
                        className="ml-0.5"
                      />
                    </span>
                  )}
                </div>
              </div>
            )
          })}
        </ScrollableTableRegion>
      ) : (
        <div className="text-xs text-gray-400">No signal changes yet.</div>
      )}
    </div>
  )
}

export default memo(SignalPanel)
