import { plural } from '../../utils/plural.mjs'
import { formatDateTime } from '../../utils/format.mjs'
import React from 'react'

const quantity = new Intl.NumberFormat(undefined, { maximumFractionDigits: 8 })

export default function PositionCoverageBanner({ coverage, fillDrift, asset }) {
  if (coverage?.hasLedgerGap !== true) return null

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
      <div className="text-gray-400 text-xs mt-0.5">
        Last sweep <time dateTime={sweepTime.toISOString()}>{formatDateTime(sweepTime, 'localStamp')}</time>
        {missingFills > 0 && (
          <> · {plural(missingFills, 'unaccounted exchange fill')}. Check Manual Trades and preview Recalculate from Fills.</>
        )}
      </div>
    </div>
  )
}
