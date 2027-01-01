import RetryBanner from '../ui/RetryBanner'
import StatusAlert from '../ui/StatusAlert'
import { memo } from 'react'
import { STATUS_SILENCE_MESSAGE } from '../../hooks/useFundStatus'
import { formatDateTime } from '../../utils/format.mjs'
import { formatOperatorErrorText } from '../../utils/formatOperatorError.mjs'
import { START_LABELS } from '../../utils/startState.mjs'

const START_STYLES = {
  starting: { tone: 'info', box: 'bg-blue-900/30 border-blue-700/50', text: 'text-blue-300' },
  retrying: { tone: 'warning', box: 'bg-amber-900/30 border-amber-700/50', text: 'text-amber-300' },
  blocked: { tone: 'error', box: 'bg-red-900/30 border-red-700/50', text: 'text-red-300' },
}

function StoppedBanner({
  status,
  hasStatus = Boolean(status),
  isRunning = status?.isRunning,
  statusSilent = status?.statusSilent,
  marketStale = status?.market?.stale,
  hasPriceOrPosition = Boolean(status?.market?.lastPrice > 0 || status?.position?.totalAsset > 0),
  unreachable,
  startup = null,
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
  // Shown without a price or position: the operator must see a fund that did not start.
  if (startup) {
    const style = START_STYLES[startup.state]
    return (
      <StatusAlert
        tone={style.tone}
        role="status"
        className={`${style.box} px-4 py-2`}
      >
        <span className={`${style.text} font-medium text-sm`}>
          {START_LABELS[startup.state]}
          {startup.nextRetryAt ? ` at ${formatDateTime(startup.nextRetryAt, 'timeInput')}` : ''}
        </span>
        {startup.error && <span className="text-gray-300 text-xs ml-2">{formatOperatorErrorText(startup.error)}</span>}
      </StatusAlert>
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

export default memo(StoppedBanner)
