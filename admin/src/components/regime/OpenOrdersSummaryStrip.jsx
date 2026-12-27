import React from 'react'
import Card from '../ui/Card'
import Button from '../ui/Button'
import { plural } from '../../utils/plural.mjs'
import { summarizeOpenOrders } from '../../utils/openOrderRelations.mjs'

const EMPTY_LIST = []

function OpenOrdersSummaryStrip({
  pendingOrdersList = EMPTY_LIST,
  celestialBodies = EMPTY_LIST,
  isDryRun = false,
  unresolvedCount = 0,
  onOpenOrders,
}) {
  const { openCount, sellCount, entryCount, uncoveredCount } = summarizeOpenOrders(
    pendingOrdersList,
    celestialBodies,
  )

  const breakdownParts = []
  if (sellCount > 0) breakdownParts.push(plural(sellCount, 'sell'))
  if (entryCount > 0) breakdownParts.push(plural(entryCount, 'entry', 'entries'))

  return (
    <Card padding="p-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <h2 className="text-sm font-medium text-gray-400">Open Orders</h2>
          {isDryRun && <span className="text-xs text-purple-400">(Simulated)</span>}
          {openCount > 0 ? (
            <span className="text-sm font-medium text-white font-mono tabular-nums">
              {plural(openCount, 'open order')}
            </span>
          ) : uncoveredCount === 0 ? (
            <span className="text-sm font-medium text-white font-mono tabular-nums">
              No open orders
            </span>
          ) : null}
          {breakdownParts.length > 0 && (
            <span className="text-xs text-gray-400">
              ({breakdownParts.join(' · ')})
            </span>
          )}
          {uncoveredCount > 0 && (
            <span className="px-2 py-0.5 rounded-sm text-xs font-medium bg-red-900/50 text-red-300 border border-red-700/60">
              {plural(uncoveredCount, 'body', 'bodies')} without a sell order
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
