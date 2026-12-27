import React from 'react'
import Card from '../ui/Card'
import Button from '../ui/Button'
import { plural } from '../../utils/plural.mjs'
import { isTpOrderType } from '../../utils/openOrderRelations.mjs'

function OpenOrdersSummaryStrip({
  pendingOrdersList,
  isDryRun = false,
  unresolvedCount = 0,
  onOpenOrders,
}) {
  const totalCount = pendingOrdersList.length
  let tpCount = 0
  for (const order of pendingOrdersList) {
    if (isTpOrderType(order.type) || order.side === 'sell') tpCount += 1
  }
  const entryCount = totalCount - tpCount

  const breakdownParts = []
  if (tpCount > 0) breakdownParts.push(`${tpCount} take-profit`)
  if (entryCount > 0) breakdownParts.push(`${entryCount} ${entryCount === 1 ? 'entry' : 'entries'}`)

  return (
    <Card padding="p-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <h2 className="text-sm font-medium text-gray-400">Open Orders</h2>
          {isDryRun && <span className="text-xs text-purple-400">(Simulated)</span>}
          <span className="text-sm font-medium text-white font-mono tabular-nums">
            {totalCount === 0 ? 'No open orders' : plural(totalCount, 'open order')}
          </span>
          {breakdownParts.length > 0 && (
            <span className="text-xs text-gray-400">
              ({breakdownParts.join(' · ')})
            </span>
          )}
          {unresolvedCount > 0 && (
            <span className="px-2 py-0.5 rounded-sm text-xs font-medium bg-amber-900/50 text-amber-300 border border-amber-700/60">
              {plural(unresolvedCount, 'unresolved placement')}
            </span>
          )}
        </div>
        <Button
          type="button"
          variant="secondary"
          size="compact-xs"
          onClick={onOpenOrders}
          className="shrink-0 self-start sm:self-auto font-medium"
        >
          View Orders &amp; Execution
        </Button>
      </div>
    </Card>
  )
}

export default React.memo(OpenOrdersSummaryStrip)
