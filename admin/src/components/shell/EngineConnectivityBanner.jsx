import { useId, useState } from 'react'
import Button from '../ui/Button'
import SafeLink from '../ui/SafeLink'
import { TOUCH_TARGET_RESET } from '../ui/touchTarget'
import { formatOperatorError } from '../../utils/formatOperatorError.mjs'
import { resolveRemediationTarget } from '../../utils/resolveRemediationTarget.mjs'

export default function EngineConnectivityBanner({
  exchange,
  pair,
  error,
  statusSilent = false,
  hasStatus = false,
  marketStale = false,
  onRetry,
  retrying = false,
  className = 'mb-4',
}) {
  const [showDetails, setShowDetails] = useState(false)
  const detailsId = useId()
  const { headline, summary, technicalDetail } = formatOperatorError(error, {
    exchange,
    statusSilent,
    hasStatus,
    marketStale,
  })
  const logsTarget = resolveRemediationTarget({
    kind: 'health',
    healthMode: 'ENGINE_DOWN',
    exchange,
    pair,
    label: headline,
  })

  return (
    <section
      role="alert"
      aria-label="Engine connectivity status"
      className={`${className} rounded-lg border border-amber-700/60 bg-amber-950/60 px-4 py-3 text-sm`.trim()}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <svg
            aria-hidden="true"
            className="w-5 h-5 text-amber-400 shrink-0"
            fill="currentColor"
            viewBox="0 0 24 24"
          >
            <path
              fillRule="evenodd"
              clipRule="evenodd"
              d="M9.401 3.003c1.155-2 4.043-2 5.197 0l7.355 12.748c1.154 2-.29 4.5-2.599 4.5H4.645c-2.309 0-3.752-2.5-2.598-4.5L9.4 3.003zM12 8.25a.75.75 0 01.75.75v3.75a.75.75 0 01-1.5 0V9a.75.75 0 01.75-.75zm0 8.25a.75.75 0 100-1.5.75.75 0 000 1.5z"
            />
          </svg>
          <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5 min-w-0">
            <span className="font-semibold text-amber-400">{headline}</span>
            <span className="text-gray-300">{summary}</span>
          </div>
        </div>
        {(technicalDetail || logsTarget || onRetry) && (
          <div className="flex flex-wrap items-center gap-2 sm:gap-3 max-w-full sm:shrink-0">
            {technicalDetail && (
              <Button
                variant="quiet-muted"
                size="sm"
                aria-expanded={showDetails}
                aria-controls={detailsId}
                onClick={() => setShowDetails(open => !open)}
              >
                {showDetails ? 'Hide details' : 'Show details'}
              </Button>
            )}
            {logsTarget && (
              <SafeLink
                to={logsTarget.to}
                title={logsTarget.hint}
                className={`min-h-11 min-w-11 ${TOUCH_TARGET_RESET} inline-flex items-center justify-center gap-1.5 rounded-sm border border-amber-600/60 bg-amber-950/80 hover:bg-amber-900/60 text-amber-200 hover:text-white text-sm font-medium px-3 py-1.5 whitespace-nowrap transition-colors`}
              >
                <span>Engine logs</span>
                <span aria-hidden="true" className="leading-none">→</span>
              </SafeLink>
            )}
            {onRetry && (
              <Button
                variant="outline"
                size="compact"
                onClick={onRetry}
                loading={retrying}
                loadingLabel="Retrying..."
                className="border border-amber-500/70 text-amber-300 hover:bg-amber-500/10 font-medium"
              >
                Retry connection
              </Button>
            )}
          </div>
        )}
      </div>
      {technicalDetail && showDetails && (
        <div
          id={detailsId}
          className="mt-3 rounded-sm border border-amber-800/60 bg-gray-950/60 px-3 py-2 font-mono text-xs text-amber-200 wrap-break-word"
        >
          {technicalDetail}
        </div>
      )}
    </section>
  )
}
