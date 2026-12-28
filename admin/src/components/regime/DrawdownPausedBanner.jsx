import React from 'react'
import Button from '../ui/Button'
import SafeLink from '../ui/SafeLink'
import StatusAlert from '../ui/StatusAlert'
import { TOUCH_TARGET_RESET } from '../ui/touchTarget'

function DrawdownPausedBanner({
  isDrawdownPaused,
  currentDrawdownPercent,
  maxDrawdownPercent,
  equityDepleted,
  drawdownResetHours,
  exchange,
  pair,
  onRequestResume,
}) {
  if (!isDrawdownPaused) return null

  const riskConfigHref = exchange && pair
    ? `/${exchange}/${encodeURIComponent(pair)}/config?tab=risk`
    : null
  const hasDrawdownStats = Number.isFinite(currentDrawdownPercent) && Number.isFinite(maxDrawdownPercent)
  const halfLimit = Number.isFinite(maxDrawdownPercent) ? `half the limit (${maxDrawdownPercent / 2}%)` : 'half the limit'
  const timedReset = drawdownResetHours > 0 ? `, ${drawdownResetHours}h pass` : ''

  return (
    <StatusAlert
      tone="error"
      className="bg-red-900/40 border-red-600/60 px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
    >
      <div className="flex items-center gap-3">
        <span className="text-red-400 text-xl" aria-hidden="true">⚠</span>
        <div>
          <div className="text-red-300 font-medium text-sm">
            Drawdown pause active — new buys halted
            {hasDrawdownStats ? ` (${currentDrawdownPercent.toFixed(1)}% / ${maxDrawdownPercent}%)` : ''}
          </div>
          <div className="text-gray-300 text-xs mt-0.5">
            {equityDepleted
              ? `Equity depleted (100% drawdown) — no time-based reset. Press Resume once funded; the pause also clears if drawdown recovers below ${halfLimit}.`
              : `New entries stay paused until drawdown falls below ${halfLimit}${timedReset} or you press Resume. Existing take-profit orders remain active.`}
          </div>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 shrink-0 self-start sm:self-auto">
        {riskConfigHref && (
          <SafeLink
            to={riskConfigHref}
            className={`min-h-11 min-w-11 ${TOUCH_TARGET_RESET} inline-flex items-center justify-center rounded-sm border border-red-500/40 bg-red-950/40 hover:bg-red-900/50 text-red-200 hover:text-white text-xs font-medium px-3 py-1.5 transition-colors`}
          >
            Risk settings
          </SafeLink>
        )}
        <Button
          onClick={onRequestResume}
          variant="success"
          size="compact-xs"
          title={equityDepleted ? 'Fund equity is depleted — the time-based auto-reset does not apply; resume manually once equity recovers.' : undefined}
          className="font-medium"
        >
          Resume
        </Button>
      </div>
    </StatusAlert>
  )
}

export default React.memo(DrawdownPausedBanner)
