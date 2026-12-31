import Button from '../ui/Button'
import StatusAlert from '../ui/StatusAlert'
import { DARK_TEXT_TOKENS } from '../ui/contrastTokens.mjs'
import { memo, useId, useState } from 'react'

function AuthDeniedBanner({ health, handleResumeFromAuthDenied, resumingAuth }) {
  const [showDetails, setShowDetails] = useState(false)
  const detailsId = useId()

  if (health.mode !== 'AUTH_DENIED') return null

  const ordersRefused = health.denialScope === 'orders'

  return (
    <StatusAlert
      tone="error"
      className="bg-red-900/40 border-red-600/60 px-4 py-3"
    >
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-start sm:items-center gap-3 min-w-0">
          <span className="text-red-400 text-xl shrink-0 mt-0.5 sm:mt-0" aria-hidden="true">🔑</span>
          <div className="min-w-0">
            <div className="text-red-300 font-medium text-sm">
              {ordersRefused ? 'Exchange refusing new orders — trading paused' : 'API key denied — trading paused'}
            </div>
            <div className="text-gray-300 text-xs mt-0.5 wrap-break-word">
              {ordersRefused
                ? `The exchange is refusing new orders${health.reason ? `: ${health.reason}` : ''}. Existing orders are left untouched. The engine tries again every 10 minutes and resumes once an order is accepted.`
                : 'The exchange rejected the API key (commonly the server IP is not on the key\'s allowlist). New orders are halted; existing orders are left untouched. Allowlist the IP, then resume — the engine also auto-resumes once an API call succeeds again.'}
            </div>
          </div>
        </div>
        <div className="flex items-center gap-3 shrink-0 self-start sm:self-center">
          {health.reason && !ordersRefused && (
            <Button
              variant="quiet-muted"
              size="sm"
              aria-expanded={showDetails}
              aria-controls={detailsId}
              onClick={() => setShowDetails(open => !open)}
            >
              {showDetails ? 'Hide technical details' : 'Show technical details'}
            </Button>
          )}
          <Button
            onClick={handleResumeFromAuthDenied}
            loading={resumingAuth}
            loadingLabel="Resuming…"
            variant="destructive"
            size="compact-xs"
            className="shrink-0 font-medium"
          >
            Resume
          </Button>
        </div>
      </div>
      {health.reason && showDetails && !ordersRefused && (
        <div
          id={detailsId}
          className={`mt-3 rounded-sm border border-red-800/60 bg-gray-950/60 px-3 py-2 font-mono text-xs ${DARK_TEXT_TOKENS.redDetail} break-all`}
        >
          {health.reason}
        </div>
      )}
    </StatusAlert>
  )
}

export default memo(AuthDeniedBanner)
