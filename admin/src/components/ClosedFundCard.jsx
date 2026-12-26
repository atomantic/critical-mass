import { memo } from 'react'
import { quoteFormatters } from '../utils/format.mjs'
import { Link } from '../lib/router'
import { plural } from '../utils/plural.mjs'
import { pnlColorClass } from '../utils/pnlFormat.mjs'
import StatusBadge from './ui/StatusBadge'
import { formatExchangeName } from './exchangeStyles'

// Closed fund summary link. Flex-wrap + min-w-0/break-words keep identity and
// result summary inside the card at any container width.
const ClosedFundCard = memo(function ClosedFundCard({ card, icon, iconClass }) {
  const { formatMoney } = quoteFormatters(card.quoteCurrency)
  return (
    <Link
      to={`/${card.exchange}/${card.pair}`}
      className="min-w-0 bg-gray-800/60 rounded-lg border border-gray-700/50 p-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 hover:bg-gray-800 transition-colors"
    >
      <div className="flex items-center gap-2 min-w-0 flex-1 basis-32">
        <span className={`w-6 h-6 flex items-center justify-center rounded-sm shrink-0 text-sm ${iconClass}`}>
          {icon}
        </span>
        <div className="min-w-0 wrap-break-word wrap-anywhere">
          <span className="font-medium text-gray-400 text-sm">{formatExchangeName(card.exchange)}</span>
          <span className="text-gray-400 mx-1">/</span>
          <span className="text-sm text-gray-400">{card.pair}</span>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs min-w-0">
        <span className="text-gray-400">{plural(card.cyclesCompleted, "cycle")}</span>
        {card.reservesPriceUnknown ? <span className="text-amber-400">Price unavailable</span> : card.realizedPnL !== 0 && (
          <span className={`font-mono ${pnlColorClass(card.realizedPnL)}`}>
            {formatMoney(card.realizedPnL, { signed: true })}
          </span>
        )}
        <StatusBadge tone="muted" size="compact">Closed</StatusBadge>
      </div>
    </Link>
  )
})

export default ClosedFundCard
