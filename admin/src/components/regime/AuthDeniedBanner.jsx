import Button from '../ui/Button'
import SafeLink from '../ui/SafeLink'
import StatusAlert from '../ui/StatusAlert'
import TechnicalDetails from '../ui/TechnicalDetails'
import { TOUCH_TARGET_RESET } from '../ui/touchTarget'
import { resolveRemediationTarget } from '../../utils/resolveRemediationTarget.mjs'
import { memo } from 'react'

function AuthDeniedBanner({ health, exchange, pair, handleResumeFromAuthDenied, resumingAuth }) {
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
      className="bg-red-900/40 border-red-600/60 px-4 py-3 overflow-hidden"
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
                ? 'The exchange is refusing new orders. Existing orders are left untouched. The engine tries again every 10 minutes and resumes once an order is accepted.'
                : 'The exchange rejected the API key (commonly the server IP is not on the key\'s allowlist). New orders are halted; existing orders are left untouched. Allowlist the IP, then resume — the engine also auto-resumes once an API call succeeds again.'}
            </div>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 sm:gap-3 max-w-full sm:shrink-0 self-start sm:self-center">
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
      {health.reason && (
        <TechnicalDetails
          detail={health.reason}
          tone="error"
          resetKey={`${ordersRefused ? 'orders' : 'auth'}\0${health.reason}`}
          className="-mx-4 -mb-3 mt-3"
        />
      )}
    </StatusAlert>
  )
}

export default memo(AuthDeniedBanner)
