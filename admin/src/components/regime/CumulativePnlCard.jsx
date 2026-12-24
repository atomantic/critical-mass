import { memo, useMemo } from 'react'
import Card from '../ui/Card'
import LoadingState from '../ui/LoadingState'
import CumulativePnlChart from '../charts/CumulativePnlChart'
import { quoteFormatters } from '../../utils/format.mjs'
import { pnlColorClass } from '../../utils/pnlFormat.mjs'
import { deriveRegimeCumulativePnl } from '../../utils/regimeFillGroups.mjs'

const EMPTY_ORDERS = []

const countDistinctOrders = (fills, side) =>
  new Set(fills.filter(f => f.side === side).map(f => f.orderId ?? f.tradeId ?? f)).size

// Display only: live funds plot the server's cycle-paired `pnlPoints`, and
// dry-run funds plot the same client derivation the simulated ledger uses.
// Nothing here recomputes realized P&L.
function CumulativePnlCard({ isDryRun, dryRunFilled = EMPTY_ORDERS, fillAggregates, fillsLoading, fillsUnavailable, quoteCurrency = 'USD' }) {
  const { formatMoney } = quoteFormatters(quoteCurrency)
  const points = useMemo(() => (isDryRun
    ? deriveRegimeCumulativePnl({ dryRunFilled })
    : (fillAggregates?.pnlPoints || []).map(point => ({ date: new Date(point.timestamp), pnl: point.pnl, cumulative: point.cumulative }))
  ), [isDryRun, dryRunFilled, fillAggregates])

  // Dry-run points come from the status snapshot, so only live funds wait on the fills read.
  if (!isDryRun && fillsLoading) {
    return <LoadingState as={Card} message="Loading cumulative P&L..." className="flex items-center justify-center text-xs" style={{ minHeight: 160 }} />
  }

  const entries = isDryRun ? countDistinctOrders(dryRunFilled, 'buy') : fillAggregates?.buyOrderCount || 0
  const tpsFilled = isDryRun ? countDistinctOrders(dryRunFilled, 'sell') : fillAggregates?.sellOrderCount || 0
  const total = points.at(-1)?.cumulative || 0

  let body
  if (points.length > 0) {
    body = (
      <>
        {!isDryRun && fillAggregates?.pnlPointsTruncated && <p className="text-xs text-gray-400 mb-2">Chart samples historical sells; cumulative total includes every sell.</p>}
        <CumulativePnlChart points={points} quoteCurrency={quoteCurrency} />
        <div className="flex justify-between text-xs text-gray-400 mt-2">
          <span>First Fill</span>
          <span className={pnlColorClass(total)}>Total: {formatMoney(total)}</span>
          <span>Latest</span>
        </div>
      </>
    )
  } else if (!isDryRun && fillsUnavailable) {
    body = <p className="text-xs text-yellow-400">Cumulative P&L unavailable.</p>
  } else {
    body = <p className="text-xs text-gray-400">No take-profit fills yet.</p>
  }

  return (
    <Card>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 mb-3">
        <h2 className="text-sm font-medium text-gray-400">Cumulative P&L</h2>
        {(isDryRun || fillAggregates) && <span className="text-xs text-gray-400">{entries} entries · {tpsFilled} TPs filled</span>}
      </div>
      {body}
    </Card>
  )
}

export default memo(CumulativePnlCard)
