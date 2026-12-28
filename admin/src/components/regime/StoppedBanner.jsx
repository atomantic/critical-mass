import RetryBanner from '../ui/RetryBanner'
import StatusAlert from '../ui/StatusAlert'
import React from 'react'
import { STATUS_SILENCE_MESSAGE } from '../../hooks/useFundStatus'

function StoppedBanner({
  status,
  hasStatus = Boolean(status),
  isRunning = status?.isRunning,
  statusSilent = status?.statusSilent,
  marketStale = status?.market?.stale,
  hasPriceOrPosition = Boolean(status?.market?.lastPrice > 0 || status?.position?.totalAsset > 0),
  unreachable,
  showStopped = false,
  onRetry,
}) {
  if (unreachable) {
    let detail = 'Engine status is unavailable'
    if (statusSilent) detail = STATUS_SILENCE_MESSAGE
    else if (hasStatus) detail = `Showing last known state${marketStale ? ' · prices may be stale' : ''}`
    return (
      <RetryBanner
        variant="inline"
        tone="warning"
        role="status"
        className="bg-orange-900/30 border border-orange-700/50 rounded-lg px-4 py-2"
        message={<span className="inline-flex flex-wrap items-center gap-2">
          <span className="text-orange-400 text-lg" aria-hidden="true">⚠</span>
          <span className="text-orange-300 font-medium">Engine Unreachable</span>
          <span className="text-gray-400 text-xs">{detail}</span>
        </span>}
        onRetry={onRetry ? () => onRetry() : undefined}
        retryLabel="Retry status"
        size="xs"
      />
    )
  }
  if (!showStopped || !hasStatus || isRunning || !hasPriceOrPosition) return null
  return (
    <StatusAlert
      tone="error"
      role="status"
      className="bg-red-900/30 border-red-700/50 px-4 py-2 flex items-center gap-3"
    >
      <span className="text-red-400 text-lg" aria-hidden="true">■</span>
      <div>
        <span className="text-red-300 font-medium text-sm">Engine Stopped</span>
        <span className="text-gray-300 text-xs ml-2">
          {marketStale
            ? 'Price from the last fill · no live market data'
            : 'Live market data streaming · no trading'}
        </span>
      </div>
    </StatusAlert>
  )
}

export default React.memo(StoppedBanner)
