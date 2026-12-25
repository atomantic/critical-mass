import Button from '../ui/Button'
import { DARK_BOUNDARY_TOKENS } from '../ui/contrastTokens.mjs'
import ScrollableTableRegion from '../ui/ScrollableTableRegion'
import { CHECKBOX_TARGET } from '../ui/touchTarget'
import { quoteFormatters, formatDateTime, formatAsset } from '../../utils/format.mjs'
import { pnlColorClass } from '../../utils/pnlFormat.mjs'
import { pairRemainder, truncId } from './tradeRules'

/**
 * The Pair with Match tab: opposite-side suggestions, the P&L of the selected
 * pair and, for a buy larger than its sell, where the unsold remainder goes.
 */
function PairMatch({ order, suggestions, selectedMatch, onToggle, remainderAsReserves, onRemainderAsReservesChange, baseCurrency, quoteCurrency }) {
  const { formatMoney, formatPrice } = quoteFormatters(quoteCurrency)
  return (
    <div>
      {suggestions.length === 0 ? (
        <p className="text-xs text-gray-400 mb-3">
          No {order.side === 'buy' ? 'sell' : 'buy'} orders available to pair with.
        </p>
      ) : (
        <ScrollableTableRegion overflow="both" aria-label="Matching orders" className="mb-3 max-h-48">
          <table className="w-full text-xs">
            <caption className="sr-only">Matching orders</caption>
            <thead className="sticky top-0 bg-gray-800">
              <tr className="text-gray-400 text-left">
                <th scope="col" className="px-2 py-1"><span className="sr-only">Select</span></th>
                <th scope="col" className="px-2 py-1">Order ID</th>
                <th scope="col" className="px-2 py-1 text-right">Size ({baseCurrency})</th>
                <th scope="col" className="px-2 py-1 text-right">Price</th>
                <th scope="col" className="px-2 py-1 text-right">Total</th>
                <th scope="col" className="px-2 py-1">Time</th>
                <th scope="col" className="px-2 py-1 text-right">Match</th>
              </tr>
            </thead>
            <tbody>
              {suggestions.map((s) => {
                const isSelected = selectedMatch?.orderId === s.orderId
                return (
                  <tr
                    key={s.orderId}
                    onClick={() => onToggle(s)}
                    className={`border-t border-gray-700/50 cursor-pointer transition-colors ${
                      isSelected
                        ? 'bg-purple-600/20 border-l-2 border-l-purple-400'
                        : 'hover:bg-gray-700/30'
                    }`}
                  >
                    <td className="px-2 py-1">
                      <Button
                        type="button"
                        variant="ghost"
                        size="bare"
                        touchTarget="always"
                        aria-pressed={isSelected}
                        aria-label={`${isSelected ? 'Deselect' : 'Select'} order ${s.orderId}`}
                        onClick={(event) => {
                          event.stopPropagation()
                          onToggle(s)
                        }}
                        className={`rounded-full focus:outline-hidden focus:ring-2 focus:ring-purple-400 focus:ring-offset-2 focus:ring-offset-gray-900 ${
                          isSelected ? 'text-purple-400' : 'text-gray-400'
                        }`}
                      >
                        <span aria-hidden="true" className={`w-3 h-3 rounded-full border inline-block ${
                          isSelected ? 'bg-purple-400 border-purple-400' : DARK_BOUNDARY_TOKENS.inactiveControl
                        }`} />
                      </Button>
                    </td>
                    <td className="px-2 py-1 font-mono text-gray-400">{truncId(s.orderId)}</td>
                    <td className="px-2 py-1 text-right text-gray-300">{formatAsset(s.totalBtc)}</td>
                    <td className="px-2 py-1 text-right text-gray-300">{formatPrice(s.avgPrice)}</td>
                    <td className="px-2 py-1 text-right text-gray-300">{formatMoney(s.totalUsdc)}</td>
                    <td className="px-2 py-1 text-gray-400 whitespace-nowrap">{s.time ? formatDateTime(s.time, 'localStamp') : '-'}</td>
                    <td className="px-2 py-1 text-right">
                      <div className="flex items-center justify-end gap-1">
                        <div className="w-12 h-1.5 bg-gray-700 rounded-full overflow-hidden">
                          <div
                            className={`h-full rounded-full ${s.score > 0.7 ? 'bg-green-400' : s.score > 0.4 ? 'bg-yellow-400' : 'bg-red-400'}`}
                            style={{ width: `${s.score * 100}%` }}
                          />
                        </div>
                        <span className="text-2xs text-gray-400 w-8 text-right">
                          {(s.score * 100).toFixed(0)}%
                        </span>
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </ScrollableTableRegion>
      )}

      {/* P&L preview when a match is selected */}
      {selectedMatch && (() => {
        const buyPrice = order.side === 'buy' ? order.avgPrice : selectedMatch.avgPrice
        const sellPrice = order.side === 'sell' ? order.avgPrice : selectedMatch.avgPrice
        const size = Math.min(order.totalBtc, selectedMatch.totalBtc)
        const { buyRemainder, sellExcess } = pairRemainder(order, selectedMatch)
        // Reserves are zero-cost, so a remainder booked as reserves leaves the
        // sale paying back the whole buy.
        const chargedSize = remainderAsReserves ? size + buyRemainder : size
        const pnl = sellPrice * size - buyPrice * chargedSize
        return (
          <div className="mb-3 p-2 rounded-sm bg-gray-800/50 border border-gray-700">
            <div className="text-xs text-gray-400 flex items-center gap-3">
              <span>Buy @ {formatPrice(buyPrice)}</span>
              {/* eslint-disable-next-line no-restricted-syntax -- decorative separator between text nodes */}
              <span className="text-gray-600">&rarr;</span>
              <span>Sell @ {formatPrice(sellPrice)}</span>
              {/* eslint-disable-next-line no-restricted-syntax -- decorative separator between text nodes */}
              <span className="text-gray-600">=</span>
              <span className={`font-medium ${pnlColorClass(pnl)}`} title={`On ${formatAsset(size, baseCurrency)}, before fees`}>
                {formatMoney(pnl, { signed: true })} P&L
              </span>
            </div>
            {buyRemainder > 0 && (
              <div className="mt-2 text-xs text-yellow-500">
                <p>
                  {remainderAsReserves
                    ? `${formatAsset(buyRemainder, baseCurrency)} of the buy is booked as zero-cost reserves, so the sale is charged the whole buy.`
                    : `${formatAsset(buyRemainder, baseCurrency)} of the buy stays open.`}
                </p>
                <label className="mt-1 flex items-center gap-2 min-h-11 md:pointer-fine:min-h-6 text-gray-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={remainderAsReserves}
                    onChange={(e) => onRemainderAsReservesChange(e.target.checked)}
                    className={`${CHECKBOX_TARGET} rounded-sm border-gray-600 bg-gray-700`}
                  />
                  Book the remainder as reserves
                </label>
              </div>
            )}
            {sellExcess > 0 && (
              <p className="mt-2 text-xs text-yellow-500">
                {formatAsset(sellExcess, baseCurrency)} of the sell has no buy in this pair and earns no P&L.
              </p>
            )}
          </div>
        )
      })()}
    </div>
  )
}

export default PairMatch
