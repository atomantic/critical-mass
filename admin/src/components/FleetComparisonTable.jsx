import { memo } from 'react'
import { Link } from '../lib/router'
import FleetEngineActions from './FleetEngineActions'
import Button from './ui/Button'
import { FormCheckbox } from './ui/FormControls'
import LoadingState from './ui/LoadingState'
import ScrollableTableRegion from './ui/ScrollableTableRegion'
import StatusBadge from './ui/StatusBadge'
import { getEngineStatusBadge, HEALTH_BADGE_TONES, REGIME_BADGE_TONES } from './ui/statusBadgeTones.mjs'
import { TOUCH_TARGET_RESET } from './ui/touchTarget'
import { EXCHANGE_COLORS, EXCHANGE_ICONS, formatExchangeName } from './exchangeStyles'
import { HEALTH_COLORS, REGIME_COLORS } from './regime/regimeStyles'
import { quoteFormatters } from '../utils/format.mjs'
import { pnlColorClass } from '../utils/pnlFormat.mjs'
import { getFundSelectionDisabledReason, isFundSelectable } from '../utils/fleetBulk.mjs'
import { START_LABELS } from '../utils/startState.mjs'
import { formatOperatorErrorText } from '../utils/formatOperatorError.mjs'
import { resolveRemediationTarget } from '../utils/resolveRemediationTarget.mjs'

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

const FleetComparisonRow = memo(function FleetComparisonRow({
  card,
  selected = false,
  selectionDisabled = false,
  onToggleSelect,
  onRetryFund,
  onRetryAll,
  pendingAction,
  onEngineAction,
}) {
  const { formatMoney } = quoteFormatters(card.quoteCurrency)
  const exchangeName = formatExchangeName(card.exchange)
  const metricsUnavailable = card.statusPending || card.statusUnavailable
  const selectable = isFundSelectable(card) && !pendingAction && !selectionDisabled
  const selectionDisabledReason = !selectable
    ? getFundSelectionDisabledReason(card, { pendingAction, selectionDisabled })
    : undefined
  const engineStatus = !metricsUnavailable
    ? getEngineStatusBadge(
        {
          isRunning: card.isRunning,
          isDryRun: card.isDryRun,
          lifecycle: card.lifecycle,
          engineDown: card.engineDown,
          startup: card.startup,
        },
        { closedFirst: true, closedTone: 'muted', stoppedLabel: 'Stopped' },
      )
    : null
  const healthStyle = HEALTH_COLORS[card.healthMode] || {}
  const healthLabel = healthStyle.label || card.healthMode
  const healthTone = HEALTH_BADGE_TONES[card.healthMode] || 'muted'
  const regimeStyle = REGIME_COLORS[card.regimeMode] || {}
  const regimeLabel = regimeStyle.label || card.regimeMode
  const regimeTone = REGIME_BADGE_TONES[card.regimeMode] || 'muted'
  const unavailableLabel = card.startup ? START_LABELS[card.startup.state] : 'Status unavailable'
  const unavailableTarget = card.statusUnavailable
    ? resolveRemediationTarget({
        kind: 'unavailable',
        startup: card.startup,
        exchange: card.exchange,
        pair: card.pair,
        label: unavailableLabel,
      })
    : null
  const healthTarget = resolveRemediationTarget({
    kind: 'health',
    healthMode: card.healthMode,
    exchange: card.exchange,
    pair: card.pair,
    label: healthLabel,
  })
  const entryBlockTarget = card.entryBlock
    ? resolveRemediationTarget({
        kind: 'entryBlock',
        entryBlock: card.entryBlock,
        exchange: card.exchange,
        pair: card.pair,
      })
    : null
  const ledgerGapTarget = card.hasLedgerGap
    ? resolveRemediationTarget({
        kind: 'ledgerGap',
        exchange: card.exchange,
        pair: card.pair,
      })
    : null

  return (
    <tr
      className={`hover:bg-gray-700/40 transition-colors ${
        selected ? 'bg-blue-950/25' : (card.statusUnavailable || card.stale ? 'bg-gray-900/30' : '')
      }`}
    >
      {/* Row selection */}
      <td className="py-3 pl-3 pr-1.5 w-9">
        <FormCheckbox
          label={`Select ${exchangeName} ${card.pair}`}
          labelClassName="sr-only"
          checked={selected}
          disabled={!selectable || !onToggleSelect}
          disabledReason={selectionDisabledReason}
          onChange={(checked) => onToggleSelect?.(card.key, checked)}
        />
      </td>

      {/* Fund (Exchange + Pair -> Dashboard) */}
      <td className="py-3 px-2 whitespace-nowrap">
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
          <>
            <StatusBadge
              tone={card.startup ? getEngineStatusBadge(card).tone : 'warning'}
              appearance="soft"
              size="pill"
              className="whitespace-nowrap"
              to={unavailableTarget?.to}
              title={unavailableTarget?.hint}
              aria-label={unavailableTarget?.ariaLabel}
              role={unavailableTarget ? undefined : 'status'}
            >
              {unavailableLabel}
            </StatusBadge>
            {card.startup?.error && (
              <p className="mt-1 text-xs text-gray-400">{formatOperatorErrorText(card.startup.error, { exchange: card.exchange })}</p>
            )}
          </>
        ) : card.statusPending ? (
          <LoadingState as="span" message="Loading status…" className="text-xs whitespace-nowrap" />
        ) : (
          <div className="flex flex-wrap items-center gap-1 text-xs max-w-xs">
            {engineStatus && (
              <StatusBadge tone={engineStatus.tone} pulse={engineStatus.pulse} size="compact">
                {engineStatus.label}
              </StatusBadge>
            )}
            <StatusBadge
              tone={healthTone}
              appearance="soft"
              size="compact"
              to={healthTarget?.to}
              title={healthTarget?.hint}
              aria-label={healthTarget?.ariaLabel}
            >
              {healthLabel}
            </StatusBadge>
            {card.regimeMode && (
              <StatusBadge tone={regimeTone} appearance="soft" size="compact">
                {regimeLabel}
              </StatusBadge>
            )}
            {card.stale && (
              <StatusBadge tone="stale" appearance="soft" size="compact">
                Status stale
              </StatusBadge>
            )}
            {card.entryBlock && (
              <StatusBadge
                tone="warning"
                appearance="soft"
                size="compact"
                to={entryBlockTarget?.to}
                title={entryBlockTarget?.hint}
                aria-label={entryBlockTarget?.ariaLabel}
              >
                Buys blocked: {card.entryBlock}
              </StatusBadge>
            )}
            {card.hasLedgerGap && (
              <StatusBadge
                tone="warning"
                appearance="soft"
                size="compact"
                to={ledgerGapTarget?.to}
                title={ledgerGapTarget?.hint}
                aria-label={ledgerGapTarget?.ariaLabel}
              >
                Ledger gap
              </StatusBadge>
            )}
          </div>
        )}
      </td>

      {/* Deployed Capital */}
      <td className="py-3 px-2 text-right whitespace-nowrap font-mono tabular-nums text-gray-200">
        {metricsUnavailable ? (
          <span className="text-gray-400">-</span>
        ) : (
          formatMoney(card.totalCostBasis)
        )}
      </td>

      {/* Unrealized P&L */}
      <td className="py-3 px-2 text-right whitespace-nowrap font-mono tabular-nums">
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
      <td className="py-3 px-2 text-right whitespace-nowrap font-mono tabular-nums">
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
      <td className="py-3 px-2 text-right whitespace-nowrap font-mono tabular-nums font-semibold">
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
      <td className="py-3 px-2 text-right whitespace-nowrap font-mono tabular-nums">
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
      <td className="py-3 px-2 text-right whitespace-nowrap font-mono tabular-nums text-gray-300">
        {metricsUnavailable ? (
          <span className="text-gray-400">-</span>
        ) : (
          card.cyclesCompleted
        )}
      </td>

      {/* Actions */}
      <td className="py-3 pl-2 pr-3 text-right whitespace-nowrap text-xs font-medium">
        <div className="inline-flex items-center justify-end gap-2">
          <FleetEngineActions
            fundKey={card.key}
            exchange={card.exchange}
            pair={card.pair}
            isRunning={card.isRunning}
            lifecycle={card.lifecycle}
            engineDown={card.engineDown}
            startup={card.startup}
            statusPending={card.statusPending}
            statusUnavailable={card.statusUnavailable}
            pendingAction={pendingAction}
            onAction={onEngineAction}
          />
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
})

const FleetComparisonTable = memo(function FleetComparisonTable({
  cards,
  sortField,
  sortDir,
  onColumnSort,
  onRetryFund,
  onRetryAll,
  pendingActions,
  onEngineAction,
  selectedKeys,
  onToggleSelect,
  onToggleSelectAll,
  selectionDisabled = false,
}) {
  const selectableKeys = cards
    .filter((card) => isFundSelectable(card) && !pendingActions?.[card.key])
    .map((card) => card.key)
  const selectedVisibleCount = selectableKeys.reduce((count, key) => count + (selectedKeys?.has(key) ? 1 : 0), 0)
  const allVisibleSelected = selectableKeys.length > 0 && selectedVisibleCount === selectableKeys.length
  const someVisibleSelected = selectedVisibleCount > 0 && !allVisibleSelected

  return (
    <section
      aria-label="Active funds table"
      className="bg-gray-800 border border-gray-700 rounded-lg overflow-hidden"
    >
      <ScrollableTableRegion overflow="x" aria-label="Active funds comparison table">
        <table className="w-full text-left border-collapse">
          <thead>
            <tr className="border-b border-gray-700 bg-gray-900/70 text-2xs font-semibold uppercase tracking-wider text-gray-400">
              <th scope="col" className="py-2.5 pl-3 pr-1.5 w-9">
                <FormCheckbox
                  label="Select all visible funds"
                  labelClassName="sr-only"
                  checked={allVisibleSelected}
                  indeterminate={someVisibleSelected}
                  disabled={selectableKeys.length === 0 || selectionDisabled || !onToggleSelectAll}
                  disabledReason={
                    selectionDisabled
                      ? 'Selection unavailable while a bulk action is in progress'
                      : selectableKeys.length === 0
                        ? 'No visible funds are currently selectable'
                        : undefined
                  }
                  onChange={(checked) => onToggleSelectAll?.(checked)}
                />
              </th>
              {COLUMNS.map((column) => {
                const isActive = sortField === column.id
                const ariaSort = isActive
                  ? (sortDir === 'asc' ? 'ascending' : 'descending')
                  : 'none'
                return (
                  <th
                    key={column.id}
                    scope="col"
                    aria-sort={ariaSort}
                    className={`py-2.5 px-2 whitespace-nowrap ${
                      column.align === 'right' ? 'text-right' : 'text-left'
                    }`}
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
              <th scope="col" className="py-2.5 pl-2 pr-3 text-right whitespace-nowrap">
                Actions
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-700/80 text-sm">
            {cards.map((card) => (
              <FleetComparisonRow
                key={card.key}
                card={card}
                selected={Boolean(selectedKeys?.has(card.key))}
                selectionDisabled={selectionDisabled}
                onToggleSelect={onToggleSelect}
                onRetryFund={onRetryFund}
                onRetryAll={onRetryAll}
                pendingAction={pendingActions?.[card.key] || null}
                onEngineAction={onEngineAction}
              />
            ))}
          </tbody>
        </table>
      </ScrollableTableRegion>
    </section>
  )
})

export default FleetComparisonTable
