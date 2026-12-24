import Button from '../ui/Button'
import StatusAlert from '../ui/StatusAlert'
import React from 'react'

function BuysPausedBanner({ buysPaused, cycleBuys, maxCycleBuys, isRunning, isDrainingOrClosed, onResetCycle, resettingCycle }) {
  return (
    <>
      {buysPaused && (
        <StatusAlert
          tone="warning"
          className="bg-yellow-900/40 border-yellow-600/60 px-4 py-3"
          icon={<span className="text-yellow-400 text-xl" aria-hidden="true">⚠</span>}
          title={`New buys paused — cycle buy-limit reached (${cycleBuys}/${maxCycleBuys})`}
          description="The bot will not open new buys until a take-profit closes the cycle. Existing take-profit orders remain active."
          action={isRunning && !isDrainingOrClosed ? (
            <Button
              onClick={onResetCycle}
              disabled={resettingCycle}
              variant="warning" size="compact-xs" className="shrink-0 font-medium"
            >
              {resettingCycle ? 'Resetting…' : 'Reset cycle & resume buying'}
            </Button>
          ) : undefined}
        />
      )}
    </>
  )
}

export default React.memo(BuysPausedBanner)
