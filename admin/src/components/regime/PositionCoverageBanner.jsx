import { plural } from '../../utils/plural.mjs'
import { formatDateTime } from '../../utils/format.mjs'
import { Link } from '../../lib/router'
import React from 'react'

const quantity = new Intl.NumberFormat(undefined, { maximumFractionDigits: 8 })

/** The fund's own orders whose fills the ledger never recorded (ledger drift sweep). */
function OwnMissingFills({ own, exchange, pair }) {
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
      {'. '}
      <Link to={`/${exchange}/${pair}/transactions`} className="text-blue-300 hover:text-blue-200 underline underline-offset-2">
        Review in Manual Trades
      </Link>
      {' '}to import them.
    </div>
  )
}

function PositionCoverageBanner({ coverage, fillDrift, asset, exchange, pair }) {
  const own = fillDrift?.own
  const hasOwnMissing = own?.orders > 0
  const hasLedgerGap = coverage?.hasLedgerGap === true
  if (!hasLedgerGap && !hasOwnMissing) return null

  if (!hasLedgerGap) {
    const sweepTime = new Date(fillDrift.checkedAt)
    return (
      <div role="status" className="bg-yellow-900/40 border border-yellow-600/60 rounded-lg px-4 py-3">
        <div className="text-yellow-300 font-medium text-sm">Fills missing from the ledger</div>
        <OwnMissingFills own={own} exchange={exchange} pair={pair} />
        {Number.isFinite(fillDrift.checkedAt) && (
          <div className="text-gray-400 text-xs mt-0.5">
            Last sweep <time dateTime={sweepTime.toISOString()}>{formatDateTime(sweepTime, 'local')}</time>
          </div>
        )}
      </div>
    )
  }

  const { ledger, checkedAt } = coverage
  const sweepTime = new Date(checkedAt)
  const missingFills = fillDrift?.fills

  return (
    <div role="status" className="bg-yellow-900/40 border border-yellow-600/60 rounded-lg px-4 py-3">
      <div className="text-yellow-300 font-medium text-sm">
        Position ledger gap ({quantity.format(ledger.unmodelled)} {asset} unmodelled)
      </div>
      <div className="text-gray-300 text-xs mt-0.5">
        Ledger net {quantity.format(ledger.net)} {asset} · In bodies {quantity.format(ledger.inBodies)} {asset} · Reserves {quantity.format(ledger.reserves)} {asset}
        {ledger.untrackedSold > 0 && <> · Untracked sells {quantity.format(ledger.untrackedSold)} {asset}</>}
      </div>
      {hasOwnMissing && <OwnMissingFills own={own} exchange={exchange} pair={pair} />}
      <div className="text-gray-400 text-xs mt-0.5">
        Last sweep <time dateTime={sweepTime.toISOString()}>{formatDateTime(sweepTime, 'localStamp')}</time>
        {missingFills > 0 && (
          <> · {plural(missingFills, 'unaccounted exchange fill')}. Check Manual Trades and preview Recalculate from Fills.</>
        )}
      </div>
    </div>
  )
}

export default React.memo(PositionCoverageBanner)
