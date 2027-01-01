import { memo } from 'react'
import Button from './ui/Button'

const FleetEngineActions = memo(function FleetEngineActions({
  fundKey,
  exchange,
  pair,
  isRunning,
  lifecycle,
  engineDown,
  startup,
  statusPending,
  statusUnavailable,
  pendingAction,
  onAction,
}) {
  if (statusPending || statusUnavailable || engineDown || lifecycle === 'closed' || !onAction) {
    return null
  }

  const busy = Boolean(pendingAction)
  const stop = (title) => (
    <Button
      type="button"
      variant="soft-danger"
      size="xs"
      loading={pendingAction === 'stop'}
      disabled={busy && pendingAction !== 'stop'}
      onClick={() => onAction(fundKey, exchange, pair, 'stop')}
      title={title}
      className="font-medium"
    >
      Stop
    </Button>
  )

  return (
    <div className="inline-flex items-center gap-1.5">
      {lifecycle === 'draining' && (
        <Button
          type="button"
          variant="success"
          size="xs"
          loading={pendingAction === 'reactivate'}
          disabled={busy && pendingAction !== 'reactivate'}
          onClick={() => onAction(fundKey, exchange, pair, 'reactivate')}
          title={
            isRunning
              ? 'Allow new entries again. Open take-profit orders stay in place.'
              : 'Allow new entries again. Click Start afterwards to resume trading.'
          }
          className="font-medium"
        >
          Reactivate
        </Button>
      )}
      {!isRunning && startup && stop('Cancel the automatic start of this fund')}
      {isRunning ? stop('Stop the regime engine for this fund') : (
        <Button
          type="button"
          variant="success"
          size="xs"
          loading={pendingAction === 'start'}
          disabled={busy && pendingAction !== 'start'}
          onClick={() => onAction(fundKey, exchange, pair, 'start')}
          title={
            lifecycle === 'draining'
              ? 'Start the engine. The fund keeps draining until you reactivate it.'
              : 'Start the regime engine for this fund'
          }
          className="font-medium"
        >
          Start
        </Button>
      )}
    </div>
  )
})

export default FleetEngineActions
