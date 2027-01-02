import Button from '../ui/Button'
import SafeLink from '../ui/SafeLink'
import StatusAlert from '../ui/StatusAlert'
import { TOUCH_TARGET_RESET } from '../ui/touchTarget'
import { resolveRemediationTarget } from '../../utils/resolveRemediationTarget.mjs'
import { memo } from 'react'

function BuysPausedBanner({
  buysPaused,
  cycleBuys,
  maxCycleBuys,
  isRunning,
  isDrainingOrClosed,
  onResetCycle,
  resettingCycle,
  cycleResetHours,
  exchange,
  pair,
}) {
  if (!buysPaused) return null

  const limitsTarget = resolveRemediationTarget({
    kind: 'entryBlock',
    entryBlock: 'cycle buy limit',
    exchange,
    pair,
  })
  const canResetCycle = isRunning && !isDrainingOrClosed

  return (
    <StatusAlert
      tone="warning"
      className="bg-yellow-900/40 border-yellow-600/60 px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
    >
      <div className="flex items-center gap-3">
        <span className="text-yellow-400 text-xl" aria-hidden="true">⚠</span>
        <div>
          <div className="text-yellow-300 font-medium text-sm">
            New buys paused — cycle buy-limit reached ({cycleBuys}/{maxCycleBuys})
          </div>
          <div className="text-gray-300 text-xs mt-0.5">
            The bot will not open new buys until a take-profit closes the cycle
            {cycleResetHours > 0 ? `, or until the count resets after ${cycleResetHours}h at the limit (only while no other cap or pause is blocking buys)` : ''}
            . Existing take-profit orders remain active.
          </div>
        </div>
      </div>
      {(limitsTarget || canResetCycle) && (
        <div className="flex flex-wrap items-center gap-2 max-w-full sm:shrink-0 self-start sm:self-auto">
          {limitsTarget && (
            <SafeLink
              to={limitsTarget.to}
              title={limitsTarget.hint}
              className={`min-h-11 min-w-11 ${TOUCH_TARGET_RESET} inline-flex items-center justify-center rounded-sm border border-yellow-500/40 bg-yellow-950/40 hover:bg-yellow-900/50 text-yellow-200 hover:text-white text-xs font-medium px-3 py-1.5 whitespace-nowrap transition-colors`}
            >
              Limits settings
            </SafeLink>
          )}
          {canResetCycle && (
            <Button
              onClick={onResetCycle}
              loading={resettingCycle}
              loadingLabel="Resetting…"
              variant="warning"
              size="compact-xs"
              className="font-medium"
            >
              Reset cycle & resume buying
            </Button>
          )}
        </div>
      )}
    </StatusAlert>
  )
}

export default memo(BuysPausedBanner)
