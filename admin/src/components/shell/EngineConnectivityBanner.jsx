import { useId, useState } from 'react'
import Button from '../ui/Button'
import { formatOperatorError } from '../../utils/formatOperatorError.mjs'

export default function EngineConnectivityBanner({
  exchange,
  error,
  statusSilent = false,
  hasStatus = false,
  marketStale = false,
  onRetry,
  retrying = false,
}) {
  const [showDetails, setShowDetails] = useState(false)
  const detailsId = useId()
  const { headline, summary, technicalDetail } = formatOperatorError(error, {
    exchange,
    statusSilent,
    hasStatus,
    marketStale,
  })

  return (
    // eslint-disable-next-line no-restricted-syntax -- shell connectivity landmark section with custom expandable detail layout
    <section
      role="alert"
      aria-label="Engine connectivity status"
      className="mb-4 rounded-lg border border-amber-700/60 bg-amber-950/60 px-4 py-3 text-sm"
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
        <div className="flex items-center gap-3 shrink-0">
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
          {onRetry && (
            <Button
              variant="outline"
              size="compact"
              onClick={onRetry}
              disabled={retrying}
              className="border border-amber-500/70 text-amber-300 hover:bg-amber-500/10 font-medium"
            >
              {retrying ? 'Retrying...' : 'Retry connection'}
            </Button>
          )}
        </div>
      </div>
      {technicalDetail && showDetails && (
        <div
          id={detailsId}
          className="mt-3 rounded border border-amber-800/60 bg-gray-950/60 px-3 py-2 font-mono text-xs text-amber-200 break-words"
        >
          {technicalDetail}
        </div>
      )}
    </section>
  )
}
