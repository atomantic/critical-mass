import Button from '../ui/Button'
import StatusAlert from '../ui/StatusAlert'
import React from 'react'

function BuysPausedBanner({ buysPaused, cycleBuys, maxCycleBuys, isRunning, isDrainingOrClosed, onResetCycle, resettingCycle, cycleResetHours }) {
  if (!buysPaused) return null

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
      {isRunning && !isDrainingOrClosed && (
        <Button
          onClick={onResetCycle}
          disabled={resettingCycle}
          variant="warning"
          size="compact-xs"
          className="shrink-0 self-start sm:self-auto font-medium"
        >
          {resettingCycle ? 'Resetting…' : 'Reset cycle & resume buying'}
        </Button>
      )}
    </StatusAlert>
  )
}

export default React.memo(BuysPausedBanner)
