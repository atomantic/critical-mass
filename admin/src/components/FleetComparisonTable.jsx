import { Link } from '../lib/router'
import Button from './ui/Button'
import LoadingState from './ui/LoadingState'
import ScrollableTableRegion from './ui/ScrollableTableRegion'
import StatusBadge from './ui/StatusBadge'
import { getEngineStatusBadge } from './ui/statusBadgeTones.mjs'
import { TOUCH_TARGET_RESET } from './ui/touchTarget'
import { EXCHANGE_COLORS, EXCHANGE_ICONS, formatExchangeName } from './exchangeStyles'
import { HEALTH_COLORS, REGIME_COLORS } from './regime/regimeStyles'
import { quoteFormatters } from '../utils/format.mjs'
import { pnlColorClass } from '../utils/pnlFormat.mjs'

const COLUMNS = [
  { id: 'pair', label: 'Fund', align: 'left' },
  { id: 'attention', label: 'Health & Regime', align: 'left' },
  { id: 'deployedCapital', label: 'Deployed', align: 'right' },
  { id: 'unrealizedPnL', label: 'Unrealized P&L', align: 'right' },
  { id: 'realizedPnL', label: 'Realized P&L', align: 'right' },
  { id: 'totalReturn', label: 'Total Return', align: 'right' },
  { id: 'estimatedApy', label: 'Est. APY', align: 'right' },
  { id: 'cycles', label: 'Cycles', align: 'right' },
]

const ROW_LINK_CLASS = `min-h-11 min-w-11 ${TOUCH_TARGET_RESET} inline-flex items-center justify-center text-blue-400 hover:text-blue-300 transition-colors`

function SortHeaderButton({ column, activeField, sortDir, onSort }) {
  const isActive = activeField === column.id
  const indicator = isActive ? (sortDir === 'asc' ? '↑' : '↓') : '↕'
  return (
    <Button
      type="button"
      variant="quiet"
      size="xs"
      onClick={() => onSort(column.id)}
      className={`uppercase tracking-wider text-2xs font-semibold px-0 py-0 gap-1 ${
        column.align === 'right' ? 'justify-end ml-auto' : 'justify-start'
      } ${isActive ? 'text-white' : 'text-gray-400 hover:text-gray-200'}`}
    >
      <span>{column.label}</span>
      <span aria-hidden="true" className={isActive ? 'text-blue-400' : 'text-gray-400'}>
        {indicator}
      </span>
    </Button>
  )
}

export default function FleetComparisonTable({
  cards,
  sortField,
  sortDir,
  onColumnSort,
  onRetryFund,
  onRetryAll,
}) {
  return (
    <section
      aria-label="Active funds table"
      className="bg-gray-800 border border-gray-700 rounded-lg overflow-hidden"
    >
      <ScrollableTableRegion overflow="x" aria-label="Active funds comparison table">
        <table className="w-full text-left border-collapse">
          <thead>
            <tr className="border-b border-gray-700 bg-gray-900/70 text-2xs font-semibold uppercase tracking-wider text-gray-400">
              {COLUMNS.map((column, index) => {
                const isActive = sortField === column.id
                const ariaSort = isActive
                  ? (sortDir === 'asc' ? 'ascending' : 'descending')
                  : 'none'
                return (
                  <th
                    key={column.id}
                    scope="col"
                    aria-sort={ariaSort}
                    className={`py-2.5 whitespace-nowrap ${
                      index === 0 ? 'pl-4 pr-2.5' : 'px-2.5'
                    } ${column.align === 'right' ? 'text-right' : 'text-left'}`}
                  >
                    <SortHeaderButton
                      column={column}
                      activeField={sortField}
                      sortDir={sortDir}
                      onSort={onColumnSort}
                    />
                  </th>
                )
              })}
              <th scope="col" className="py-2.5 pl-3 pr-4 text-right whitespace-nowrap">
                Actions
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-700/80 text-sm">
            {cards.map((card) => {
              const { formatMoney } = quoteFormatters(card.quoteCurrency)
              const exchangeName = formatExchangeName(card.exchange)
              const metricsUnavailable = card.statusPending || card.statusUnavailable
              const engineStatus = !metricsUnavailable
                ? getEngineStatusBadge(
                    {
                      isRunning: card.isRunning,
                      isDryRun: card.isDryRun,
                      lifecycle: card.lifecycle,
                      engineDown: card.engineDown,
                    },
                    { closedFirst: true, closedTone: 'muted', stoppedLabel: 'Stopped' },
                  )
                : null
              const healthStyle = HEALTH_COLORS[card.healthMode] || {}
              const healthColor = healthStyle.text || 'text-gray-400'
              const healthLabel = healthStyle.label || card.healthMode
              const regimeStyle = REGIME_COLORS[card.regimeMode] || {}
              const regimeLabel = regimeStyle.label || card.regimeMode

              return (
                <tr
                  key={card.key}
                  className={`hover:bg-gray-700/40 transition-colors ${
                    card.statusUnavailable || card.stale ? 'bg-gray-900/30' : ''
                  }`}
                >
                  {/* Fund (Exchange + Pair -> Dashboard) */}
                  <td className="py-3 pl-4 pr-3 whitespace-nowrap">
                    <Link
                      to={`/${card.exchange}/${card.pair}`}
                      title="Open fund dashboard"
                      className={`min-h-11 ${TOUCH_TARGET_RESET} inline-flex items-center gap-2.5 text-white hover:text-blue-400 transition-colors`}
                    >
                      <span
                        aria-hidden="true"
                        className={`w-6 h-6 flex items-center justify-center rounded-sm shrink-0 text-xs ${
                          EXCHANGE_COLORS[card.exchange] || 'bg-gray-600'
                        }`}
                      >
                        {EXCHANGE_ICONS[card.exchange] || '?'}
                      </span>
                      <span className="font-semibold">{exchangeName}</span>
                      <span className="text-gray-400">/</span>
                      <span className="text-gray-300 font-medium">{card.pair}</span>
                    </Link>
                  </td>

                  {/* Health & Regime */}
                  <td className="py-3 px-2.5">
                    {card.statusUnavailable ? (
                      <span
                        className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-amber-900/40 text-amber-300 border border-amber-700/60 whitespace-nowrap"
                        role="status"
                      >
                        Status unavailable
                      </span>
                    ) : card.statusPending ? (
                      <LoadingState as="span" message="Loading status…" className="text-xs whitespace-nowrap" />
                    ) : (
                      <div className="flex flex-wrap items-center gap-1 text-xs max-w-xs">
                        {engineStatus && (
                          <StatusBadge tone={engineStatus.tone} pulse={engineStatus.pulse} size="compact">
                            {engineStatus.label}
                          </StatusBadge>
                        )}
                        <span className={`px-2 py-0.5 rounded-sm bg-gray-700 ${healthColor}`}>
                          {healthLabel}
                        </span>
                        {card.regimeMode && (
                          <span
                            className={`px-2 py-0.5 rounded-sm ${regimeStyle.bg || 'bg-gray-700'} ${
                              regimeStyle.text || 'text-gray-300'
                            }`}
                          >
                            {regimeLabel}
                          </span>
                        )}
                        {card.stale && (
                          <span className="px-2 py-0.5 rounded-sm bg-amber-900/60 text-amber-200">
                            Status stale
                          </span>
                        )}
                        {card.entryBlock && (
                          <span className="px-2 py-0.5 rounded-sm bg-amber-900/60 text-amber-200">
                            Buys blocked: {card.entryBlock}
                          </span>
                        )}
                        {card.hasLedgerGap && (
                          <span className="px-2 py-0.5 rounded-sm bg-amber-900/60 text-amber-200">
                            Ledger gap
                          </span>
                        )}
                      </div>
                    )}
                  </td>

                  {/* Deployed Capital */}
                  <td className="py-3 px-3 text-right whitespace-nowrap font-mono tabular-nums text-gray-200">
                    {metricsUnavailable ? (
                      <span className="text-gray-400">-</span>
                    ) : (
                      formatMoney(card.totalCostBasis)
                    )}
                  </td>

                  {/* Unrealized P&L */}
                  <td className="py-3 px-3 text-right whitespace-nowrap font-mono tabular-nums">
                    {metricsUnavailable ? (
                      <span className="text-gray-400">-</span>
                    ) : card.unrealizedPriceUnknown ? (
                      <span className="text-amber-400 text-xs">Price unavailable</span>
                    ) : card.totalAssetQty > 0 && card.lastPrice > 0 ? (
                      <span className={pnlColorClass(card.unrealizedPnL)}>
                        {formatMoney(card.unrealizedPnL, { signed: true })}
                      </span>
                    ) : (
                      <span className="text-gray-400">-</span>
                    )}
                  </td>

                  {/* Realized P&L */}
                  <td className="py-3 px-3 text-right whitespace-nowrap font-mono tabular-nums">
                    {metricsUnavailable ? (
                      <span className="text-gray-400">-</span>
                    ) : card.reservesPriceUnknown ? (
                      <span className="text-amber-400 text-xs">Price unavailable</span>
                    ) : (
                      <span className={pnlColorClass(card.realizedPnL)}>
                        {formatMoney(card.realizedPnL, { signed: true })}
                      </span>
                    )}
                  </td>

                  {/* Total Return */}
                  <td className="py-3 px-3 text-right whitespace-nowrap font-mono tabular-nums font-semibold">
                    {metricsUnavailable ? (
                      <span className="text-gray-400 font-normal">-</span>
                    ) : card.priceUnknown ? (
                      <span className="text-amber-400 text-xs font-normal">Price unavailable</span>
                    ) : (
                      <span className={pnlColorClass(card.totalReturn)}>
                        {formatMoney(card.totalReturn, { signed: true })}
                      </span>
                    )}
                  </td>

                  {/* Est. APY */}
                  <td className="py-3 px-3 text-right whitespace-nowrap font-mono tabular-nums">
                    {metricsUnavailable ? (
                      <span className="text-gray-400">-</span>
                    ) : card.priceUnknown ? (
                      <span className="text-amber-400 text-xs">Price unavailable</span>
                    ) : card.projectionReady ? (
                      <span className={pnlColorClass(card.estimatedApy)}>
                        {card.estimatedApy.toFixed(1)}%{card.isApyClamped ? ' (capped)' : ''}
                      </span>
                    ) : (
                      <span className="text-gray-400 text-xs">Awaiting 24h</span>
                    )}
                  </td>

                  {/* Cycles */}
                  <td className="py-3 px-3 text-right whitespace-nowrap font-mono tabular-nums text-gray-300">
                    {metricsUnavailable ? (
                      <span className="text-gray-400">-</span>
                    ) : (
                      card.cyclesCompleted
                    )}
                  </td>

                  {/* Actions */}
                  <td className="py-3 pl-3 pr-4 text-right whitespace-nowrap text-xs font-medium">
                    <div className="inline-flex items-center justify-end gap-2">
                      {card.statusUnavailable && (
                        <Button variant="secondary" size="xs" onClick={onRetryAll}>
                          Retry
                        </Button>
                      )}
                      {card.stale && !card.statusUnavailable && (
                        <Button variant="secondary" size="xs" onClick={() => onRetryFund(card.key)}>
                          Retry
                        </Button>
                      )}
                      <Link
                        to={`/${card.exchange}/${card.pair}/config`}
                        className={ROW_LINK_CLASS}
                      >
                        Config
                      </Link>
                      {!card.statusUnavailable && (
                        <Link
                          to={`/${card.exchange}/${card.pair}/transactions`}
                          className={ROW_LINK_CLASS}
                        >
                          Transactions
                        </Link>
                      )}
                      <Link
                        to={`/${card.exchange}/${card.pair}/logs`}
                        className={ROW_LINK_CLASS}
                      >
                        Logs
                      </Link>
                    </div>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </ScrollableTableRegion>
    </section>
  )
}
