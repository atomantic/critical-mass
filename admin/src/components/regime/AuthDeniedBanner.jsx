import Button from '../ui/Button'
import SafeLink from '../ui/SafeLink'
import StatusAlert from '../ui/StatusAlert'
import { TOUCH_TARGET_RESET } from '../ui/touchTarget'
import { DARK_TEXT_TOKENS } from '../ui/contrastTokens.mjs'
import { resolveRemediationTarget } from '../../utils/resolveRemediationTarget.mjs'
import { memo, useId, useState } from 'react'

function AuthDeniedBanner({ health, exchange, pair, handleResumeFromAuthDenied, resumingAuth }) {
  const [showDetails, setShowDetails] = useState(false)
  const detailsId = useId()

  if (health.mode !== 'AUTH_DENIED') return null

  const ordersRefused = health.denialScope === 'orders'
  const remediationTarget = resolveRemediationTarget({
    kind: 'health',
    healthMode: health.mode,
    denialScope: health.denialScope,
    exchange,
    pair,
  })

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
        <div className="flex flex-wrap items-center gap-2 sm:gap-3 max-w-full sm:shrink-0 self-start sm:self-center">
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
          {remediationTarget && (
            <SafeLink
              to={remediationTarget.to}
              title={remediationTarget.hint}
              className={`min-h-11 min-w-11 ${TOUCH_TARGET_RESET} inline-flex items-center justify-center rounded-sm border border-red-500/40 bg-red-950/40 hover:bg-red-900/50 text-red-200 hover:text-white text-xs font-medium px-3 py-1.5 whitespace-nowrap transition-colors`}
            >
              {ordersRefused ? 'Engine logs' : 'Exchange keys'}
            </SafeLink>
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
