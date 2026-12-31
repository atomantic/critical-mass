import { memo } from 'react'
import { plural } from '../../utils/plural.mjs'
import { formatExchangeName } from '../exchangeStyles'
import { AlertTriangle } from '../icons'
import ConfirmDialog from '../ui/ConfirmDialog'

// The confirmations for the actions owned by useRegimeDashboardActions. Each is
// mounted by the dashboard next to the control state it reads, renders nothing
// while closed, and is given only its own open flag, pending flag and handlers.

export const CancelLadderConfirmation = memo(function CancelLadderConfirmation({ open, busy, orderCount, onClose, onConfirm }) {
  if (!open) return null
  const orderLabel = plural(orderCount, 'resting ladder buy order').slice(String(orderCount).length + 1)

  return (
    <ConfirmDialog
      id="cancel-ladder"
      title="Cancel ladder orders?"
      description={<>
        Cancels <span className="text-amber-300 font-medium">{orderCount}</span> {orderLabel} on the exchange and switches this fund to single orders.
      </>}
      cancelLabel="Keep ladder"
      confirmLabel="Cancel ladder orders"
      busyLabel="Cancelling orders…"
      busy={busy}
      onClose={onClose}
      onConfirm={onConfirm}
    >
      <p className="text-gray-400 text-xs mb-4">
        With single orders, volatility or timer triggers place post-only limit buys below the current bid.
        Your saved Entry Mode is not changed: if it is Ladder, or Auto-Switch on Vol is on, the next cycle can ladder again.
      </p>
    </ConfirmDialog>
  )
})

export const CollapseAllConfirmation = memo(function CollapseAllConfirmation({ open, busy, bodyCount, recoveryTargetsEnabled = false, onClose, onConfirm }) {
  if (!open) return null
  return (
    <ConfirmDialog
      id="collapse-all"
      title="Collapse All Bodies"
      description={<>
        Cancel <span className="text-amber-300 font-medium">{bodyCount}</span> body TP orders, combine all buys into a single body, and place one new TP order.
      </>}
      cancelLabel="Keep bodies"
      confirmLabel="Collapse All"
      busyLabel="Collapsing…"
      confirmVariant="caution"
      busy={busy}
      onClose={onClose}
      onConfirm={onConfirm}
    >
      <p className="text-gray-400 text-xs mb-4">
        {recoveryTargetsEnabled
          ? "Aborts if any TP has a partial fill. A combined body that qualifies for Recovery Targets can get a new take-profit price based on the moving averages and the profitability floor."
          : "Aborts if any TP has a partial fill. The combined sell price is based on the highest body's take-profit, so coins from lower bodies may wait for a higher price than before."}
      </p>
    </ConfirmDialog>
  )
})

export const ResumeDrawdownConfirmation = memo(function ResumeDrawdownConfirmation({ open, busy = false, error = '', onClose, onConfirm }) {
  if (!open) return null
  return (
    <ConfirmDialog
      id="drawdown-resume"
      title="Resume from Drawdown Pause"
      description="Resume trading from the drawdown pause? This resets the peak equity to current levels."
      confirmLabel="Resume Trading"
      busyLabel="Resuming…"
      confirmVariant="success"
      busy={busy}
      error={error}
      onClose={onClose}
      onConfirm={onConfirm}
    />
  )
})

export const RollUpConfirmation = memo(function RollUpConfirmation({ rollUp, busy, onClose, onConfirm }) {
  if (!rollUp) return null
  return (
    <ConfirmDialog
      id="roll-up"
      title="Roll Up Body"
      description={<>
        Merge body <span className="font-mono text-yellow-400">{rollUp.bodyLabel}</span> into <span className="font-mono text-green-400">{rollUp.targetLabel}</span>?
      </>}
      cancelLabel="Keep separate"
      confirmLabel="Roll Up"
      busyLabel="Merging..."
      confirmVariant="warning"
      busy={busy}
      onClose={onClose}
      onConfirm={() => onConfirm(rollUp.bodyId)}
    >
      <p className="text-gray-400 text-xs mb-4">
        Both TP orders will be cancelled, buys combined, and a new TP placed for the merged body.
      </p>
    </ConfirmDialog>
  )
})

export const PlaceLadderConfirmation = memo(function PlaceLadderConfirmation({
  open,
  busy = false,
  exchange,
  orderCount,
  highPrice,
  lowPrice,
  totalBudget,
  targetPrice = null,
  onClose,
  onConfirm,
}) {
  if (!open) return null
  const exchangeName = formatExchangeName(typeof exchange === 'string' ? exchange.trim() : '') || 'Exchange'
  const hasRange = Boolean(highPrice && lowPrice && highPrice !== lowPrice)
  const singlePrice = highPrice || lowPrice || null
  const rangeText = hasRange ? `${highPrice} – ${lowPrice}` : singlePrice

  return (
    <ConfirmDialog
      id="place-ladder"
      title={`Place ${plural(orderCount, 'ladder order')}?`}
      description={<>
        Places {plural(orderCount, 'live buy limit order')} on {exchangeName}
        {hasRange ? (
          <> from <span className="font-mono text-white tabular-nums">{highPrice}</span> to <span className="font-mono text-white tabular-nums">{lowPrice}</span></>
        ) : singlePrice ? (
          <> at <span className="font-mono text-white tabular-nums">{singlePrice}</span></>
        ) : null}
        {' '}using <span className="font-mono text-white tabular-nums">{totalBudget}</span> budget.
      </>}
      cancelLabel="Cancel"
      confirmLabel={`Place ${plural(orderCount, 'Order')}`}
      busyLabel="Placing..."
      variant="default"
      busy={busy}
      onClose={onClose}
      onConfirm={onConfirm}
    >
      <div className="bg-amber-500/10 border-l-2 border-amber-400 rounded-r-sm p-3 mb-4 flex items-start gap-2.5 text-xs text-gray-200">
        <AlertTriangle size={16} className="text-amber-400 mt-0.5 shrink-0" />
        <p>
          Existing resting ladder buys will be replaced. Draft settings are saved and match the live engine.
        </p>
      </div>
      <div className="bg-gray-900 border border-gray-700 rounded-lg px-3.5 py-2.5 mb-5 space-y-1.5 text-xs font-mono tabular-nums">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-white">{plural(orderCount, 'order')}</span>
          {rangeText && <span className="text-gray-300">{rangeText}</span>}
          <span className="text-white">Budget {totalBudget}</span>
        </div>
        {targetPrice && (
          <div className="flex items-center justify-between gap-2 pt-1.5 border-t border-gray-800 text-gray-300">
            <span>Target floor (this ladder only)</span>
            <span className="text-amber-300">{targetPrice}</span>
          </div>
        )}
      </div>
    </ConfirmDialog>
  )
})
