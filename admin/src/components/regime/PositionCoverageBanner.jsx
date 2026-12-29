import { plural } from '../../utils/plural.mjs'
import { formatDateTime } from '../../utils/format.mjs'
import { Link } from '../../lib/router'
import Button from '../ui/Button'
import React from 'react'

const quantity = new Intl.NumberFormat(undefined, { maximumFractionDigits: 8 })

/** The fund's own orders whose fills the ledger never recorded (ledger drift sweep). */
function OwnMissingFills({ own, exchange, pair, hasDirectAction }) {
  const count = own.orders
  return (
    <div className="text-yellow-200 text-xs mt-1">
      {count} of this fund&apos;s own {count === 1 ? 'order has' : 'orders have'} fills missing from the ledger
      {own.orderIds?.length > 0 && (
        <>
          {own.orderIds.length < count && <> (showing {own.orderIds.length})</>}
          : <span className="font-mono break-all">{own.orderIds.join(', ')}</span>
        </>
      )}
      {hasDirectAction ? '.' : (
        <>
          {'. '}
          <Link to={`/${exchange}/${pair}/transactions`} className="text-blue-300 hover:text-blue-200 underline underline-offset-2">
            Review in Manual Trades
          </Link>
          {' '}to import them.
        </>
      )}
    </div>
  )
}

function ManualTradesAttentionLine({ count }) {
  return (
    <div className="text-yellow-200 text-xs mt-1">
      {plural(count, 'manual trade')} {count === 1 ? 'needs' : 'need'} attention.
    </div>
  )
}

function PositionCoverageBanner({ coverage, fillDrift, manualTradesAttentionCount = 0, asset, exchange, pair, onReconcile }) {
  const own = fillDrift?.own
  const hasOwnMissing = own?.orders > 0
  const hasLedgerGap = coverage?.hasLedgerGap === true
  const hasManualTradesAttention = manualTradesAttentionCount > 0
  if (!hasLedgerGap && !hasOwnMissing && !hasManualTradesAttention) return null

  const hasDirectAction = typeof onReconcile === 'function'
  const actionButton = hasDirectAction ? (
    <Button
      variant="caution"
      size="xs"
      onClick={onReconcile}
      className="shrink-0 font-medium"
    >
      Reconcile Ledger
    </Button>
  ) : null

  if (!hasLedgerGap && !hasOwnMissing) {
    return (
      <div role="status" className="bg-yellow-900/40 border border-yellow-600/60 rounded-lg px-4 py-3 flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-yellow-300 font-medium text-sm">Manual trades need attention</div>
          <ManualTradesAttentionLine count={manualTradesAttentionCount} />
        </div>
        {actionButton}
      </div>
    )
  }

  if (!hasLedgerGap) {
    const sweepTime = new Date(fillDrift.checkedAt)
    return (
      <div role="status" className="bg-yellow-900/40 border border-yellow-600/60 rounded-lg px-4 py-3 flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-yellow-300 font-medium text-sm">Fills missing from the ledger</div>
          <OwnMissingFills own={own} exchange={exchange} pair={pair} hasDirectAction={hasDirectAction} />
          {hasManualTradesAttention && <ManualTradesAttentionLine count={manualTradesAttentionCount} />}
          {Number.isFinite(fillDrift.checkedAt) && (
            <div className="text-gray-400 text-xs mt-0.5">
              Last sweep <time dateTime={sweepTime.toISOString()}>{formatDateTime(sweepTime, 'local')}</time>
            </div>
          )}
        </div>
        {actionButton}
      </div>
    )
  }

  const { ledger, checkedAt } = coverage
  const sweepTime = new Date(checkedAt)
  const missingFills = fillDrift?.fills

  return (
    <div role="status" className="bg-yellow-900/40 border border-yellow-600/60 rounded-lg px-4 py-3 flex flex-wrap items-center justify-between gap-3">
      <div className="min-w-0">
        <div className="text-yellow-300 font-medium text-sm">
          Position ledger gap ({quantity.format(ledger.unmodelled)} {asset} unmodelled)
        </div>
        <div className="text-gray-300 text-xs mt-0.5">
          Ledger net {quantity.format(ledger.net)} {asset} · In bodies {quantity.format(ledger.inBodies)} {asset} · Reserves {quantity.format(ledger.reserves)} {asset}
          {ledger.untrackedSold > 0 && <> · Untracked sells {quantity.format(ledger.untrackedSold)} {asset}</>}
        </div>
        {hasOwnMissing && <OwnMissingFills own={own} exchange={exchange} pair={pair} hasDirectAction={hasDirectAction} />}
        {hasManualTradesAttention && <ManualTradesAttentionLine count={manualTradesAttentionCount} />}
        <div className="text-gray-400 text-xs mt-0.5">
          Last sweep <time dateTime={sweepTime.toISOString()}>{formatDateTime(sweepTime, 'localStamp')}</time>
          {missingFills > 0 && (
            <>
              {' · '}
              {plural(missingFills, 'unaccounted exchange fill')}
              {!hasDirectAction && '. Check Manual Trades and preview Recalculate from Fills.'}
            </>
          )}
        </div>
      </div>
      {actionButton}
    </div>
  )
}

export default React.memo(PositionCoverageBanner)
