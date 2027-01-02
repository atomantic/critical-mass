import Button from '../ui/Button'
import RetryBanner from '../ui/RetryBanner'
import SafeLink from '../ui/SafeLink'
import StatusAlert from '../ui/StatusAlert'
import { TOUCH_TARGET_RESET } from '../ui/touchTarget'
import { memo } from 'react'
import { STATUS_SILENCE_MESSAGE } from '../../hooks/useFundStatus'
import { formatDateTime } from '../../utils/format.mjs'
import { formatOperatorErrorText } from '../../utils/formatOperatorError.mjs'
import { resolveRemediationTarget } from '../../utils/resolveRemediationTarget.mjs'
import { START_LABELS } from '../../utils/startState.mjs'

const LINK_BASE_CLASS = `min-h-11 min-w-11 ${TOUCH_TARGET_RESET} inline-flex items-center justify-center rounded-sm border text-xs font-medium px-3 py-1.5 whitespace-nowrap transition-colors`

const START_STYLES = {
  starting: {
    tone: 'info',
    box: 'bg-blue-900/30 border-blue-700/50',
    text: 'text-blue-300',
    link: 'border-blue-500/40 bg-blue-950/40 hover:bg-blue-900/50 text-blue-200 hover:text-white',
  },
  retrying: {
    tone: 'warning',
    box: 'bg-amber-900/30 border-amber-700/50',
    text: 'text-amber-300',
    link: 'border-amber-500/40 bg-amber-950/40 hover:bg-amber-900/50 text-amber-200 hover:text-white',
  },
  blocked: {
    tone: 'error',
    box: 'bg-red-900/30 border-red-700/50',
    text: 'text-red-300',
    link: 'border-red-500/40 bg-red-950/40 hover:bg-red-900/50 text-red-200 hover:text-white',
  },
}

function StoppedBanner({
  status,
  hasStatus = Boolean(status),
  isRunning = status?.isRunning,
  statusSilent = status?.statusSilent,
  marketStale = status?.market?.stale,
  hasPriceOrPosition = Boolean(status?.market?.lastPrice > 0 || status?.position?.totalAsset > 0),
  lifecycle = status?.lifecycle?.lifecycle,
  unreachable,
  startup = null,
  showStopped = false,
  onRetry,
  exchange,
  pair,
  onStart,
  starting = false,
}) {
  if (unreachable) {
    let detail = 'Engine status is unavailable'
    if (statusSilent) detail = STATUS_SILENCE_MESSAGE
    else if (hasStatus) detail = `Showing last known state${marketStale ? ' · prices may be stale' : ''}`
    const logsTarget = resolveRemediationTarget({
      kind: 'unavailable',
      startup: null,
      exchange,
      pair,
      label: 'Engine unreachable',
    })
    return (
      <RetryBanner
        variant="inline"
        tone="warning"
        role="status"
        className="bg-orange-900/30 border border-orange-700/50 rounded-lg px-4 py-2 justify-between"
        message={<span className="inline-flex flex-wrap items-center gap-2">
          <span className="text-orange-400 text-lg" aria-hidden="true">⚠</span>
          <span className="text-orange-300 font-medium">Engine Unreachable</span>
          <span className="text-gray-400 text-xs">{detail}</span>
        </span>}
        onRetry={onRetry ? () => onRetry() : undefined}
        retryLabel="Retry status"
        size="xs"
        actions={logsTarget ? (
          <SafeLink
            to={logsTarget.to}
            title={logsTarget.hint}
            className={`${LINK_BASE_CLASS} border-orange-500/40 bg-orange-950/40 hover:bg-orange-900/50 text-orange-200 hover:text-white`}
          >
            Engine logs
          </SafeLink>
        ) : undefined}
      />
    )
  }
  // Shown without a price or position: the operator must see a fund that did not start.
  if (startup) {
    const style = START_STYLES[startup.state]
    const logsTarget = resolveRemediationTarget({
      kind: 'unavailable',
      startup,
      exchange,
      pair,
      label: START_LABELS[startup.state],
    })
    return (
      <StatusAlert
        tone={style.tone}
        role="status"
        className={`${style.box} px-4 py-2 flex flex-col sm:flex-row sm:items-center justify-between gap-2`}
      >
        <div className="min-w-0">
          <span className={`${style.text} font-medium text-sm`}>
            {START_LABELS[startup.state]}
            {startup.nextRetryAt ? ` at ${formatDateTime(startup.nextRetryAt, 'timeInput')}` : ''}
          </span>
          {startup.error && <span className="text-gray-300 text-xs ml-2">{formatOperatorErrorText(startup.error)}</span>}
        </div>
        {logsTarget && (
          <div className="flex flex-wrap items-center gap-2 shrink-0 self-start sm:self-auto">
            <SafeLink
              to={logsTarget.to}
              title={logsTarget.hint}
              className={`${LINK_BASE_CLASS} ${style.link}`}
            >
              Engine logs
            </SafeLink>
          </div>
        )}
      </StatusAlert>
    )
  }
  if (!showStopped || !hasStatus || isRunning || !hasPriceOrPosition) return null
  const canStart = Boolean(onStart)
    && !unreachable
    && !statusSilent
    && !status?.engineDown
    && isRunning === false
    && lifecycle !== 'closed'
  const logsTarget = resolveRemediationTarget({
    kind: 'logs',
    exchange,
    pair,
    label: 'Engine stopped',
  })
  return (
    <StatusAlert
      tone="error"
      role="status"
      className="bg-red-900/30 border-red-700/50 px-4 py-2 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
    >
      <div className="flex items-center gap-3 min-w-0">
        <span className="text-red-400 text-lg shrink-0" aria-hidden="true">■</span>
        <div className="min-w-0">
          <span className="text-red-300 font-medium text-sm">Engine Stopped</span>
          <span className="text-gray-300 text-xs ml-2">
            {marketStale
              ? 'Price from the last fill · no live market data'
              : 'Live market data streaming · no trading'}
          </span>
        </div>
      </div>
      {(logsTarget || canStart) && (
        <div className="flex flex-wrap items-center gap-2 max-w-full sm:shrink-0 self-start sm:self-auto">
          {logsTarget && (
            <SafeLink
              to={logsTarget.to}
              title={logsTarget.hint}
              className={`${LINK_BASE_CLASS} border-red-500/40 bg-red-950/40 hover:bg-red-900/50 text-red-200 hover:text-white`}
            >
              Engine logs
            </SafeLink>
          )}
          {canStart && (
            <Button
              onClick={onStart}
              loading={starting}
              loadingLabel="Starting…"
              variant="success"
              size="compact-xs"
              className="font-medium"
            >
              Start engine
            </Button>
          )}
        </div>
      )}
    </StatusAlert>
  )
}

export default memo(StoppedBanner)
