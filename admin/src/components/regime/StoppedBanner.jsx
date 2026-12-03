import React from 'react'
import Button from '../ui/Button'
import { STATUS_SILENCE_MESSAGE } from '../../hooks/useFundStatus'

export default function StoppedBanner({ status, unreachable, showStopped = false, onRetry }) {
  if (unreachable) {
    let detail = 'Engine status is unavailable'
    if (status?.statusSilent) detail = STATUS_SILENCE_MESSAGE
    else if (status) detail = `Showing last known state${status.market?.stale ? ' · prices may be stale' : ''}`
    return (
      <div role="status" className="bg-orange-900/30 border border-orange-700/50 rounded-lg px-4 py-2 flex items-center gap-3">
        <span className="text-orange-400 text-lg" aria-hidden="true">⚠</span>
        <div>
          <span className="text-orange-300 font-medium text-sm">Engine Unreachable</span>
          <span className="text-gray-400 text-xs ml-2">{detail}</span>
        </div>
        {onRetry && <Button onClick={() => onRetry()} variant="secondary" size="xs">Retry status</Button>}
      </div>
    )
  }
  if (!showStopped || !status || status.isRunning || !(status.market?.lastPrice > 0 || status.position?.totalAsset > 0)) return null
  return (
    <div className="bg-red-900/30 border border-red-700/50 rounded-lg px-4 py-2 flex items-center gap-3">
      <span className="text-red-400 text-lg" aria-hidden="true">■</span>
      <div>
        <span className="text-red-300 font-medium text-sm">Engine Stopped</span>
        <span className="text-gray-400 text-xs ml-2">Live market data streaming &middot; no trading</span>
      </div>
    </div>
  )
}
