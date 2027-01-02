import ClearableFilterInput from '../ui/ClearableFilterInput'
import RetryBanner from '../ui/RetryBanner'
import Card from '../ui/Card'
import LoadingState from '../ui/LoadingState'
import StatusBadge from '../ui/StatusBadge'
import InfoTooltip from '../ui/InfoTooltip'
import { DARK_TEXT_TOKENS } from '../ui/contrastTokens.mjs'
import ScrollableTableRegion from '../ui/ScrollableTableRegion'
import { Chevron } from '../ui/CollapsibleSection'
import { quoteFormatters, formatDateTime, formatAsset, formatDuration } from '../../utils/format.mjs'
import { buildFundLogsHref, buildFundTransactionsHref, resolveFundFromPath } from '../../utils/fundLinks.mjs'
import SafeLink from '../ui/SafeLink'
import Button from '../ui/Button'
import { Fragment, memo, useContext, useEffect, useId, useMemo, useRef, useState } from 'react'
import { plural } from '../../utils/plural.mjs'
import {
  compareCycleGroupsByRecency, deriveRegimeFillGroups, searchRegimeFillGroups, visibleOrphanBuys,
  deriveDryRunFillGroups, searchDryRunFillGroups,
} from '../../utils/regimeFillGroups.mjs'
import { formatTimestamp } from './regimeFormat'
import { pnlColorClass } from '../../utils/pnlFormat.mjs'
import { FundReturnsContext } from './FundReturnsContext'

const EMPTY = []

function GrandTotalsBar({ shownSellCount, shownCycleCount, totalPnl, totalHoldback, asset, fundWide, quoteCurrency }) {
  const { formatMoney } = quoteFormatters(quoteCurrency)
  const { realizedReturn, unattributedReturn, reservesValue, priceUnknown, lastPrice } = useContext(FundReturnsContext)
  const quotePnl = fundWide ? (realizedReturn ?? totalPnl) : totalPnl
  // The fund total is cash gained (sales − buys + the open position's cost).
  // Older sales that lost their buy links make the rows sum to something else.
  const unattributed = fundWide && Math.abs(unattributedReturn || 0) >= 0.005 ? unattributedReturn : 0
  // A cycle or order-ID filter has its own holdback quantity. Use the fund's
  // market mark for that subset and the server's valuation for the full fund.
  const reservesUsd = fundWide ? reservesValue : totalHoldback * lastPrice
  const markUnavailable = priceUnknown || (!fundWide && !(lastPrice > 0))
  const grandTotal = quotePnl + reservesUsd
  // Signed: a stale-TP oversell can draw reserves below zero
  // net (#770), and the grand total must include it either way.
  const showReserves = totalHoldback !== 0
  const reservesClass = totalHoldback < 0 ? 'text-amber-400' : 'text-cyan-400'
  return (
    <>
    <div className="flex items-center justify-between px-2 py-1.5 bg-gray-700/30 rounded-sm text-xs">
      <span className="text-gray-400">{plural(shownSellCount, "sell")} across {plural(shownCycleCount, "cycle")}</span>
      <span className="font-mono">
        <span className={pnlColorClass(quotePnl)}>
          {quotePnl !== 0 ? formatMoney(quotePnl, { signed: true }) : '—'}
        </span>
        {showReserves && (
          <>
            <span className={`ml-1 ${reservesClass}`}>{totalHoldback < 0 ? '−' : '+'}{formatAsset(Math.abs(totalHoldback))} {asset}</span>
            {markUnavailable && <span className="ml-1 text-amber-400">(price unavailable)</span>}
            {!markUnavailable && Number.isFinite(reservesUsd) && reservesUsd !== 0 && (
              <>
                <span className={`ml-1 ${totalHoldback < 0 ? DARK_TEXT_TOKENS.amberAccent : DARK_TEXT_TOKENS.cyanAccent}`}>({formatMoney(reservesUsd)})</span>
                <span className={`ml-2 font-bold ${grandTotal >= 0 ? 'text-green-300' : 'text-red-300'}`}>
                  = {formatMoney(grandTotal, { signed: true })}
                </span>
              </>
            )}
          </>
        )}
      </span>
    </div>
    {unattributed !== 0 && (
      <div className="px-2 pt-1 text-[11px] text-gray-400">
        Total is sales − buys + cost of the open position. The sales below add up to{' '}
        <span className="font-mono">{formatMoney(quotePnl - unattributed, { signed: true })}</span>; the other{' '}
        <span className={`font-mono ${pnlColorClass(unattributed)}`}>{formatMoney(unattributed, { signed: true })}</span>{' '}
        is not tied to one sale, because older sales lost their buy links.
      </div>
    )}
    </>
  )
}

// One cycle's sales reconciled to their P&L (net proceeds − the cost charged
// to those sales), then the cycle's own buys and average prices. The buys a
// cycle made are not always the ones its sales sold, so the two are separate.
function CycleCostLine({ cost, quoteCurrency }) {
  const { formatMoney, formatPrice } = quoteFormatters(quoteCurrency)
  if (!cost || !(cost.totalBought > 0 || cost.totalSold > 0)) return null
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-0.5 px-3 pb-2 -mt-1 text-2xs font-mono text-gray-400">
      {cost.soldProceeds > 0 && (
        <span className="basis-full inline-flex items-center gap-1 flex-wrap">
          <span>
            Sold <span className="text-gray-300">{formatMoney(cost.soldProceeds)}</span>
            {' − '}cost of sold <span className="text-gray-300">{formatMoney(cost.soldProceeds - cost.totalPnl)}</span>
            {' = '}<span className={pnlColorClass(cost.totalPnl)}>{formatMoney(cost.totalPnl, { signed: true })}</span>
          </span>
          <InfoTooltip
            tip="Net of fees. Cost is what these sales were charged for the buys they closed."
            label="Cycle net P&L details"
            width="w-72"
            className="ml-0"
          />
        </span>
      )}
      {cost.totalBought > 0 && <>
        <span className="inline-flex items-center gap-0.5">
          <span>Bought in cycle <span className="text-gray-300">{formatMoney(cost.totalCost)}</span></span>
          <InfoTooltip
            tip="Every buy made in this cycle, including any still open or sold in another cycle"
            label="Cycle buys details"
            width="w-72"
            className="ml-0"
          />
        </span>
        <span>Avg entry <span className="text-gray-300">{formatPrice(cost.totalCost / cost.totalBought)}</span></span>
      </>}
      {cost.totalSold > 0 && <span>Avg exit <span className="text-gray-300">{formatPrice(cost.totalProceeds / cost.totalSold)}</span></span>}
    </div>
  )
}

// Column header for each fills table. Each instance gets its own id, so the
// holdback explanation appears once per table instead of on every sell row.
function FillsTableHeader({ asset }) {
  const pnlId = useId()
  return (
    <tr className="text-gray-400 text-xs border-b border-gray-700">
      <th scope="col" className="text-left py-1.5 pr-1 w-6"><span className="sr-only">Details</span></th>
      <th scope="col" className="text-left py-1.5 pr-2">Order ID</th>
      <th scope="col" className="text-right py-1.5 pr-2">Size ({asset})</th>
      <th scope="col" className="text-right py-1.5 pr-2">Price</th>
      <th scope="col" className="text-right py-1.5 pr-2">Value</th>
      <th scope="col" aria-labelledby={pnlId} className="text-right py-1.5 pr-2">
        <span className="inline-flex items-center justify-end gap-0.5">
          <span id={pnlId}>P&L</span>
          <InfoTooltip
            tip={`The +amount beside a sell's P&L is holdback: ${asset} retained as zero-cost reserves.`}
            label="Holdback details"
            width="w-72"
            className="ml-0"
          />
        </span>
      </th>
      <th scope="col" className="text-right py-1.5">Filled</th>
    </tr>
  )
}

/**
 * RegimeDashboard "Filled Orders" section. Owns its cycle toggle, search and
 * expansion state; cycle accounting comes from regimeFillGroups.mjs (live:
 * shared/cycle-pairing.mjs via deriveRegimeFillGroups; dry-run:
 * deriveDryRunFillGroups). Parent passes only fetched data.
 */
function FilledOrdersSection({ fillsLoading = false, fillsUnavailable = false, engineOffline = false, retry, liveFills, fillAggregates, isDryRun, dryRunFilled: dryRunFilledProp, pendingOrdersList, asset, quoteCurrency = 'USD', transactionsPath, exchange, pair }) {
  const { formatMoney, formatPrice } = quoteFormatters(quoteCurrency)
  const parsedFund = resolveFundFromPath(transactionsPath)
  const resolvedExchange = exchange || parsedFund.exchange
  const resolvedPair = pair || parsedFund.pair
  const disclosureId = useId()
  const renderOrderIdLinks = (orderId, linkClassName = 'text-blue-400 hover:text-blue-300 hover:underline') => {
    if (!orderId) return null
    const txHref = buildFundTransactionsHref(resolvedExchange, resolvedPair, { search: orderId })
    const logsHref = buildFundLogsHref(resolvedExchange, resolvedPair, { q: orderId })
    if (!txHref || !logsHref) return orderId
    return (
      <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
        <SafeLink
          to={txHref}
          title={`View transactions for ${orderId}`}
          className={linkClassName}
        >
          {orderId}
        </SafeLink>
        <SafeLink
          to={logsHref}
          aria-label={`View engine logs for ${orderId}`}
          title={`View engine logs for ${orderId}`}
          className="inline-flex items-center px-1 py-0.5 rounded-sm text-2xs font-sans font-medium text-blue-400 hover:text-blue-300 hover:bg-blue-500/15 hover:underline whitespace-nowrap transition-colors"
        >
          Logs
        </SafeLink>
      </span>
    )
  }
  const dryRunFilled = dryRunFilledProp || EMPTY
  const [showAllCycles, setShowAllCycles] = useState(true)
  const [expandedFills, setExpandedFills] = useState(new Set())
  const [expandedCycles, setExpandedCycles] = useState(new Set())
  const [fillSearchId, setFillSearchId] = useState('')

  // Compute filtered fills for display based on cycle toggle
  const filteredFills = useMemo(() => {
    if (!liveFills || liveFills.length === 0) {
      return []
    }
    if (showAllCycles) {
      return liveFills
    }
    // Find the most recent cycleId by comparing cycle numbers
    const currentCycleId = fillAggregates?.latestCycleId || liveFills.reduce((latest, f) => {
      if (!f.cycleId) return latest
      if (!latest) return f.cycleId
      const latestNum = parseInt(latest.replace('cycle-', '')) || 0
      const fillNum = parseInt(f.cycleId.replace('cycle-', '')) || 0
      return fillNum > latestNum ? f.cycleId : latest
    }, null)
    return liveFills.filter(f => f.cycleId === currentCycleId)
  }, [liveFills, showAllCycles, fillAggregates])

  // Historical work depends only on the selected fill snapshot, never ticker status.
  const historicalFillGroups = useMemo(() => {
    const recent = deriveRegimeFillGroups(filteredFills, asset)
    if (!fillAggregates) return recent
    const sellsByCycleId = new Map()
    for (const group of recent.sellGroups) {
      const cycleId = group.sell.cycleId || 'unknown'
      let cycleSells = sellsByCycleId.get(cycleId)
      if (!cycleSells) {
        cycleSells = []
        sellsByCycleId.set(cycleId, cycleSells)
      }
      cycleSells.push(group)
    }
    const summaries = showAllCycles ? fillAggregates.fillCycleGroups : fillAggregates.fillCycleGroups?.filter(c => c.cycleId === fillAggregates.latestCycleId)
    const cycleGroups = (summaries || []).map(cycle => ({
      ...cycle,
      minTs: cycle.minTs ?? Infinity,
      maxTs: cycle.maxTs ?? 0,
      sells: sellsByCycleId.get(cycle.cycleId) || [],
    })).sort(compareCycleGroupsByRecency)
    return {
      ...recent,
      orphanCandidates: fillAggregates.openFillsTruncated ? [] : recent.orphanCandidates,
      cycleGroups,
      totalPnl: showAllCycles ? fillAggregates.totalPnl : cycleGroups.reduce((sum, cycle) => sum + cycle.totalPnl, 0),
      totalHoldback: showAllCycles ? fillAggregates.totalHoldback : cycleGroups.reduce((sum, cycle) => sum + cycle.totalHoldback, 0),
    }
  }, [filteredFills, fillAggregates, showAllCycles, asset])
  const searchedFillGroups = useMemo(() => searchRegimeFillGroups(historicalFillGroups, fillSearchId), [historicalFillGroups, fillSearchId])

  // Derive the most recent cycle ID from filtered fills
  const mostRecentCycleId = useMemo(() => {
    if (fillAggregates?.latestCycleId) return fillAggregates.latestCycleId
    if (!filteredFills || filteredFills.length === 0) return null
    return filteredFills.reduce((latest, f) => {
      if (!f.cycleId) return latest
      if (!latest) return f.cycleId
      const latestNum = parseInt(latest.replace('cycle-', '')) || 0
      const fillNum = parseInt(f.cycleId.replace('cycle-', '')) || 0
      return fillNum > latestNum ? f.cycleId : latest
    }, null)
  }, [filteredFills, fillAggregates])

  // Auto-expand most recent cycle on mount / when cycle list changes
  const cycleInitRef = useRef(false)
  useEffect(() => {
    if (mostRecentCycleId && !cycleInitRef.current) {
      setExpandedCycles(new Set([mostRecentCycleId]))
      cycleInitRef.current = true
    }
  }, [mostRecentCycleId])

  const searchedDryRunFillGroups = useMemo(
    () => (isDryRun ? searchDryRunFillGroups(deriveDryRunFillGroups(dryRunFilled), fillSearchId) : null),
    [isDryRun, dryRunFilled, fillSearchId],
  )
  const shownGroups = isDryRun ? searchedDryRunFillGroups : searchedFillGroups
  const orphanedBuys = isDryRun ? [] : visibleOrphanBuys(searchedFillGroups.orphanCandidates, pendingOrdersList)
  const matchingOrders = shownGroups.sellGroups.length + orphanedBuys.length
  const fillFilterStatus = !fillSearchId.trim() ? '' : matchingOrders === 0 ? 'No filled orders match' : plural(matchingOrders, 'matching order')
  const selectedCycle = fillAggregates?.cycles?.find(cycle => cycle.cycleId === fillAggregates.latestCycleId)
  // The server's per-cycle fill totals (all of the cycle's own buys and sells),
  // keyed by the cycle group IDs below, where fills with no cycle are 'unknown'.
  const cycleCosts = useMemo(() => new Map((fillAggregates?.cycles ?? [])
    .map(cycle => [cycle.cycleId === 'current' ? 'unknown' : cycle.cycleId, cycle])), [fillAggregates?.cycles])
  const visibleFillCount = showAllCycles
    ? (fillAggregates?.fillCount ?? filteredFills.length)
    : (selectedCycle ? selectedCycle.entryCount + selectedCycle.exitCount : filteredFills.length)
  const hasTruncation = !isDryRun && Boolean(
    fillAggregates?.detailsTruncated
    || fillAggregates?.openFillsTruncated
    || fillAggregates?.fillCyclesTruncated,
  )

  return (
    <Card>
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <h2 className="text-sm font-medium text-gray-400">Filled Orders</h2>
        <div className="flex flex-wrap items-center gap-2 sm:gap-3">
          {!isDryRun && (fillAggregates?.fillCount || liveFills?.length) > 0 && (
            <Button
              type="button"
              onClick={e => { e.currentTarget.focus(); setShowAllCycles(!showAllCycles); setExpandedCycles(new Set()); cycleInitRef.current = false }}
              variant={showAllCycles ? 'primary' : 'secondary'} size="xs" className="focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-cyan-400"
            >
              {showAllCycles ? 'All Cycles' : 'Current Cycle'}
            </Button>
          )}
          {((isDryRun && dryRunFilled.length > 0) || (!isDryRun && visibleFillCount > 0)) && (
            <span className="text-xs text-gray-400">
              {isDryRun
                ? dryRunFilled.length
                : visibleFillCount
              } fills
              {!isDryRun && (() => {
                const cc = showAllCycles ? (fillAggregates?.cycleCount ?? new Set(filteredFills.map(f => f.cycleId).filter(Boolean)).size) : new Set(filteredFills.map(f => f.cycleId).filter(Boolean)).size
                return cc > 0 ? ` (${plural(cc, 'cycle')})` : ''
              })()}
            </span>
          )}
          {!(engineOffline && !isDryRun && visibleFillCount === 0) && (
            <ClearableFilterInput
              aria-label="Filter fills by ID"
              value={fillSearchId}
              onChange={setFillSearchId}
              placeholder="Filter by ID…"
              clearLabel="Clear fill ID filter"
              className="w-full sm:w-36"
            />
          )}
          <span role="status" className="sr-only">{fillFilterStatus}</span>
          {hasTruncation && (transactionsPath || (resolvedExchange && resolvedPair)) && (() => {
            const trimmedSearch = fillSearchId.trim()
            const transactionsHref = (exchange && pair)
              ? buildFundTransactionsHref(exchange, pair, { search: trimmedSearch })
              : (trimmedSearch
                ? `${transactionsPath}${transactionsPath.includes('?') ? '&' : '?'}search=${encodeURIComponent(trimmedSearch)}`
                : transactionsPath)
            return (
              <SafeLink
                to={transactionsHref}
                className="text-xs font-medium text-blue-400 hover:text-blue-300 hover:underline whitespace-nowrap"
              >
                View all in Transactions
              </SafeLink>
            )
          })()}
        </div>
      </div>
      {fillsLoading && !isDryRun ? (
        // First fills read still pending: never show "no filled orders" or a
        // zero/partial P&L total in its place.
        <LoadingState message="Loading fills…" className="text-sm text-center py-4" />
      ) : (<>
      {fillsUnavailable && !isDryRun && !engineOffline && (
        <RetryBanner
          role="status"
          variant="inline"
          className="py-4"
          message={<>Fills unavailable{(fillAggregates?.fillCount || liveFills?.length) > 0 ? ' — showing last good fills (stale)' : ''}.</>}
          onRetry={retry}
          retryLabel="Retry fills"
          size="inline"
          buttonVariant="link"
        />
      )}
      {(isDryRun
        ? dryRunFilled.length
        : visibleFillCount
      ) === 0 ? (
        <div className="text-gray-400 text-sm text-center py-4">
          {!isDryRun && (fillAggregates?.fillCount || liveFills?.length) > 0 && !showAllCycles
            ? 'No fills in current cycle (toggle to see all cycles)'
            : fillsUnavailable
              ? (engineOffline ? 'No cached fills available while the engine is offline.' : null)
              : 'No filled orders yet'
          }
        </div>
      ) : (
        /* Filled Sells with expandable buy sub-rows */
        <div>
          {!isDryRun && fillAggregates?.detailsTruncated && <p className="text-xs text-gray-400 mb-2">Recent order details shown. Cycle and grand totals include all fills.</p>}
          {!isDryRun && fillAggregates?.openFillsTruncated && <p className="text-xs text-gray-400 mb-2">Unpaired buy details exceed the display limit and are omitted.</p>}
          {!isDryRun && fillAggregates?.fillCyclesTruncated && <p className="text-xs text-gray-400 mb-2">Showing the latest {fillAggregates.fillCycleGroups.length} of {fillAggregates.fillCycleCount} cycles.</p>}
          {(() => {
            const toggleFill = (key) => {
              setExpandedFills(prev => {
                const next = new Set(prev)
                if (next.has(key)) next.delete(key)
                else next.add(key)
                return next
              })
            }

            // Build sell groups: each = { sell, buys[], key }
            const sellGroups = shownGroups.sellGroups

            if (sellGroups.length === 0 && orphanedBuys.length === 0 && (isDryRun || searchedFillGroups.cycleGroups.length === 0)) {
              return <div className="text-gray-400 text-sm text-center py-4">{fillSearchId ? 'No matching orders' : 'No filled sells yet'}</div>
            }

            // Source of truth: sum of per-sell pnl across all cycles. The engine's
            // contract is buy(n)→sell(1) per cycle, so each sell's pnl reflects its
            // paired buys' cost basis. Summing across cycles gives total realized USD.
            const totalPnl = shownGroups.totalPnl

            // Shared sell + buy row renderer
            const renderSellRow = (group) => {
              const isExpanded = expandedFills.has(group.key)
              const detailsId = `${disclosureId}-fill-${encodeURIComponent(group.key)}`
              const sell = group.sell
              const buys = group.buys
              const sellPrice = sell.fillPrice || sell.price
              const sellValue = sell.quoteAmount || ((sell.size || 0) * (sellPrice || 0))
              const sellPnl = sell.pnl ?? null
              const sellHoldback = isDryRun ? sell.holdbackAsset : sell.holdback
              const sellTime = sell.filledAt || sell.timestamp
              // Net proceeds and the cost this sale was charged, so the row's
              // P&L can be checked: proceeds − cost = P&L.
              const netProceeds = !isDryRun && sellPnl !== null && Number.isFinite(sell.pnlProceeds) ? sell.pnlProceeds : null
              const costOfSold = netProceeds === null ? null : netProceeds - sellPnl

              return (
                <Fragment key={group.key}>
                  <tbody>
                  <tr className="border-b border-gray-700 hover:bg-gray-700/40 transition-colors">
                    <td className="py-1.5 pr-1 text-gray-400 text-xs">
                      {(buys.length > 0 || sell.duplicateTpNote || sell.untrackedSell || costOfSold !== null) && (
                        // eslint-disable-next-line no-restricted-syntax -- row expander
                        <button type="button" aria-label={`Buy details for filled sell ${sell.orderId} (${group.key})`}
                          aria-expanded={isExpanded} aria-controls={detailsId}
                          className="min-h-11 min-w-11 inline-flex items-center justify-center rounded-sm focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-cyan-400"
                          onClick={() => toggleFill(group.key)}>
                          <Chevron open={isExpanded} />
                        </button>
                      )}
                    </td>
                    <td className="py-1.5 pr-2 font-mono text-xs text-gray-400 whitespace-nowrap">
                      {renderOrderIdLinks(sell.orderId)}
                      {buys.length > 0 && <span className="text-gray-400 ml-1">({plural(buys.length, 'buy')})</span>}
                      {buys.length === 0 && sell.duplicateTpNote && (
                        <span className="inline-flex items-center gap-0.5 ml-1">
                          <span className={DARK_TEXT_TOKENS.yellowNote}>(dup TP)</span>
                          <InfoTooltip
                            tip={sell.duplicateTpNote}
                            label={`Duplicate TP details for ${sell.orderId}`}
                            width="w-72"
                            className="ml-0"
                          />
                        </span>
                      )}
                      {buys.length === 0 && sell.untrackedSell && !sell.duplicateTpNote && <span className={`${DARK_TEXT_TOKENS.yellowNote} ml-1`}>(orphan)</span>}
                    </td>
                    <td className="text-right py-1.5 pr-2 font-mono text-white text-xs">
                      {formatAsset(sell.size)}
                    </td>
                    <td className="text-right py-1.5 pr-2 font-mono text-white text-xs">
                      {formatPrice(sellPrice)}
                    </td>
                    <td className="text-right py-1.5 pr-2 font-mono text-gray-400 text-xs">
                      {formatMoney(sellValue)}
                    </td>
                    <td className={`text-right py-1.5 pr-2 font-mono text-xs ${
                      sellPnl !== null ? (pnlColorClass(sellPnl)) : 'text-gray-400'
                    }`}>
                      <span className="inline-flex items-center justify-end gap-0.5 flex-wrap">
                        <span>{sellPnl !== null ? formatMoney(sellPnl, { signed: true }) : '—'}</span>
                        {sellHoldback > 0 && (
                          <span className="inline-flex items-center gap-0.5 ml-1 text-cyan-400 whitespace-nowrap">
                            <span>+{formatAsset(sellHoldback)}</span>
                          </span>
                        )}
                        {!isDryRun && sell.reservesSold > 0 && (
                          <span className="inline-flex items-center gap-0.5 ml-1 text-amber-400 whitespace-nowrap">
                            <span>−{formatAsset(sell.reservesSold)}</span>
                            <InfoTooltip
                              tip={`Sold beyond the body's holdings — drawn from ${asset} reserves`}
                              label={`Reserves drawn details for ${sell.orderId}`}
                              width="w-72"
                              className="ml-0"
                            />
                          </span>
                        )}
                      </span>
                    </td>
                    <td className="text-right py-1.5 font-mono text-gray-400 text-xs">
                      {formatTimestamp(sellTime)}
                    </td>
                  </tr>
                  </tbody>
                  <tbody id={detailsId} hidden={!isExpanded}>
                  {isExpanded && buys.length === 0 && (sell.duplicateTpNote || sell.untrackedSell) && (
                    <tr className="border-b border-gray-700/30 bg-gray-700/20">
                      <td className="py-1 pr-1"></td>
                      <td colSpan={6} className={`py-1.5 pl-5 text-xs ${DARK_TEXT_TOKENS.yellowNote} italic`}>
                        {sell.duplicateTpNote || 'Untracked sell — buy orders linked to original TP'}
                        {(sell.bodyCostBasis ?? sell.satelliteCostBasis) > 0 && <span className="ml-2 text-gray-400">Cost basis: {formatMoney(sell.bodyCostBasis ?? sell.satelliteCostBasis)}</span>}
                      </td>
                    </tr>
                  )}
                  {isExpanded && costOfSold !== null && (
                    <tr className="border-b border-gray-700/30 bg-gray-700/20">
                      <td className="py-1 pr-1"></td>
                      <td colSpan={6} className="py-1.5 pl-5 text-xs font-mono text-gray-400">
                        Net proceeds <span className="text-gray-300">{formatMoney(netProceeds)}</span>
                        {' − '}cost <span className="text-gray-300">{formatMoney(costOfSold)}</span>
                        {' = '}<span className={pnlColorClass(sellPnl)}>{formatMoney(sellPnl, { signed: true })}</span>
                        {buys.length === 0 && !sell.duplicateTpNote && !sell.untrackedSell && (
                          <span className={`ml-2 font-sans italic ${DARK_TEXT_TOKENS.yellowNote}`}>No linked buys are available for this sale.</span>
                        )}
                      </td>
                    </tr>
                  )}
                  {isExpanded && buys.map((buy, idx) => {
                    const buyPrice = buy.fillPrice || buy.price
                    const buyValue = buy.quoteAmount || ((buy.size || 0) * (buyPrice || 0))
                    const buyTime = buy.filledAt || buy.timestamp
                    const fillTimeMs = isDryRun
                      ? (buy.filledAt && buy.placedAt ? buy.filledAt - buy.placedAt : null)
                      : buy.fillTimeMs
                    return (
                      <tr key={`${group.key}-buy-${buy.orderId || buy.tradeId}-${idx}`}
                        className="border-b border-gray-700/30 bg-gray-700/20"
                      >
                        <td className="py-1 pr-1"></td>
                        <td className="py-1 pr-2 font-mono text-xs text-gray-400 pl-5 whitespace-nowrap">
                          <span className={`${DARK_TEXT_TOKENS.greenAccent} mr-1`}>BUY</span>
                          {renderOrderIdLinks(buy.orderId)}
                        </td>
                        <td className="text-right py-1 pr-2 font-mono text-xs text-gray-300">
                          {formatAsset(buy.size)}
                        </td>
                        <td className="text-right py-1 pr-2 font-mono text-xs text-gray-300">
                          {formatPrice(buyPrice)}
                        </td>
                        <td className="text-right py-1 pr-2 font-mono text-xs text-gray-400">
                          {formatMoney(buyValue)}
                        </td>
                        {/* A buy has no P&L; its fill duration sits under the Filled timestamp, not the P&L header. */}
                        <td className="text-right py-1 pr-2 font-mono text-xs text-gray-400"></td>
                        <td className="text-right py-1 font-mono text-xs text-gray-400">
                          {formatTimestamp(buyTime)}
                          {Number.isFinite(fillTimeMs) && (
                            <span className="block">in {formatDuration(fillTimeMs)}</span>
                          )}
                        </td>
                      </tr>
                    )
                  })}
                  </tbody>
                </Fragment>
              )
            }

            // --- DryRun: flat table (no cycle grouping) ---
            if (isDryRun) {
              const { totalHoldback } = searchedDryRunFillGroups
              return (
                <ScrollableTableRegion aria-label="Filled orders">
                  <table className="w-full text-sm">
                    <caption className="sr-only">Filled orders</caption>
                    <thead>
                      <FillsTableHeader asset={asset} />
                    </thead>
                    <tbody>
                      {sellGroups.length > 1 && (
                        <tr className="border-b border-gray-600 bg-gray-700/30 font-medium">
                          <td className="py-1.5 pr-1"></td>
                          <td className="py-1.5 pr-2 text-gray-400 text-xs" colSpan={4}>Totals ({plural(sellGroups.length, "sell")})</td>
                          <td className={`text-right py-1.5 pr-2 font-mono text-xs ${pnlColorClass(totalPnl)}`}>
                            {totalPnl !== 0 ? formatMoney(totalPnl, { signed: true }) : '—'}
                            {totalHoldback > 0 && (
                              <span className="inline-flex items-center gap-0.5 ml-1 text-cyan-400 whitespace-nowrap">
                                <span>+{formatAsset(totalHoldback)}</span>
                                <InfoTooltip
                                  tip={`Total holdback ${asset}`}
                                  label="Total holdback details"
                                  className="ml-0"
                                />
                              </span>
                            )}
                          </td>
                          <td className="text-right py-1.5"></td>
                        </tr>
                      )}
                    </tbody>
                    {sellGroups.map(renderSellRow)}
                  </table>
                </ScrollableTableRegion>
              )
            }

            // --- Live: cycle-grouped layout ---
            const { cycleGroups, totalHoldback } = searchedFillGroups
            const shownSellCount = fillSearchId ? sellGroups.length
              : showAllCycles ? fillAggregates?.sellOrderCount ?? sellGroups.length
                : cycleGroups.reduce((sum, cycle) => sum + (cycle.sellCount ?? cycle.sells.length), 0)
            const shownCycleCount = !fillSearchId && showAllCycles
              ? fillAggregates?.fillCycleCount ?? cycleGroups.length : cycleGroups.length

            return (
              <div className="space-y-2">
                {/* Grand totals bar */}
                {cycleGroups.length > 0 && (
                  <GrandTotalsBar shownSellCount={shownSellCount} shownCycleCount={shownCycleCount}
                    totalPnl={totalPnl} totalHoldback={totalHoldback} asset={asset} fundWide={showAllCycles && !fillSearchId} quoteCurrency={quoteCurrency} />
                )}
                {/* Orphaned buys (not linked to any sell) */}
                {!isDryRun && orphanedBuys && orphanedBuys.length > 0 && (
                  <div className="border border-yellow-700/40 rounded-lg">
                    {/* eslint-disable-next-line no-restricted-syntax -- disclosure toggle */}
                    <button type="button"
                      aria-expanded={expandedCycles.has('orphans')} aria-controls={`${disclosureId}-orphans`}
                      className="w-full min-h-11 flex items-center justify-between text-left px-3 py-2 hover:bg-gray-700/40 transition-colors focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-cyan-400"
                      onClick={() => {
                        setExpandedCycles(prev => {
                          const next = new Set(prev)
                          if (next.has('orphans')) next.delete('orphans')
                          else next.add('orphans')
                          return next
                        })
                      }}
                    >
                      <span className="flex items-center gap-2">
                        <Chevron open={expandedCycles.has('orphans')} />
                        <StatusBadge tone="draining" appearance="soft">Orphaned</StatusBadge>
                        {' '}
                        <span className="text-xs text-gray-400">{plural(orphanedBuys.length, "buy")} not linked to any sell</span>
                      </span>
                      {' '}
                      <span className="font-mono text-xs text-yellow-400">{formatAsset(orphanedBuys.reduce((s, b) => s + (b.size || 0), 0))} {asset}</span>
                    </button>
                    <ScrollableTableRegion id={`${disclosureId}-orphans`} hidden={!expandedCycles.has('orphans')} aria-label="Orphaned buys scrollable table">
                    {expandedCycles.has('orphans') && (
                      <div className="border-t border-gray-700">
                        <table className="w-full text-sm">
                          <caption className="sr-only">Orphaned buys</caption>
                          <thead>
                            <tr className="text-gray-400 text-xs border-b border-gray-700">
                              <th scope="col" className="text-left py-1.5 pr-1 w-6"><span className="sr-only">Details</span></th>
                              <th scope="col" className="text-left py-1.5 pr-2">Order ID</th>
                              <th scope="col" className="text-right py-1.5 pr-2">Size ({asset})</th>
                              <th scope="col" className="text-right py-1.5 pr-2">Price</th>
                              <th scope="col" className="text-right py-1.5 pr-2">Value</th>
                              <th scope="col" className="text-right py-1.5 pr-2">Cycle</th>
                              <th scope="col" className="text-right py-1.5">Filled</th>
                            </tr>
                          </thead>
                          <tbody>
                            {orphanedBuys.map((buy, idx) => {
                              const buyPrice = buy.fillPrice || buy.price
                              const buyValue = buy.quoteAmount || ((buy.size || 0) * (buyPrice || 0))
                              return (
                                <tr key={`orphan-${buy.orderId}-${idx}`} className="border-b border-gray-700/30">
                                  <td className="py-1 pr-1"></td>
                                  <td className={`py-1 pr-2 font-mono text-xs whitespace-nowrap ${DARK_TEXT_TOKENS.yellowNote}`}>
                                    {renderOrderIdLinks(buy.orderId, `${DARK_TEXT_TOKENS.yellowNote} hover:underline`)}
                                  </td>
                                  <td className="text-right py-1 pr-2 font-mono text-xs text-gray-300">
                                    {formatAsset(buy.size)}
                                  </td>
                                  <td className="text-right py-1 pr-2 font-mono text-xs text-gray-300">
                                    {formatPrice(buyPrice)}
                                  </td>
                                  <td className="text-right py-1 pr-2 font-mono text-xs text-gray-400">
                                    {formatMoney(buyValue)}
                                  </td>
                                  <td className="text-right py-1 pr-2 font-mono text-xs text-gray-400">
                                    {buy.cycleId?.replace('cycle-', '#') || '—'}
                                  </td>
                                  <td className="text-right py-1 font-mono text-xs text-gray-400">
                                    {formatTimestamp(buy.timestamp || buy.filledAt)}
                                  </td>
                                </tr>
                              )
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}
                    </ScrollableTableRegion>
                  </div>
                )}
                {cycleGroups.map(cycle => {
                  const isCurrentCycle = cycle.cycleId === mostRecentCycleId
                  const isCycleExpanded = expandedCycles.has(cycle.cycleId)
                  const cycleLabel = cycle.cycleId === 'unknown' ? 'Unassigned' : cycle.cycleId.replace('cycle-', '#')
                  const cycleTxHref = cycle.cycleId && cycle.cycleId !== 'unknown'
                    ? buildFundTransactionsHref(resolvedExchange, resolvedPair, { cycle: cycle.cycleId })
                    : null

                  return (
                    <div key={cycle.cycleId} className="border border-gray-700 rounded-lg">
                      <div className="flex items-center justify-between gap-2 hover:bg-gray-700/40 transition-colors">
                        {/* eslint-disable-next-line no-restricted-syntax -- disclosure toggle */}
                        <button type="button"
                          aria-expanded={isCycleExpanded} aria-controls={`${disclosureId}-cycle-${encodeURIComponent(cycle.cycleId)}`}
                          className="flex-1 min-w-0 min-h-11 flex items-center justify-between text-left px-3 py-2 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-cyan-400"
                          onClick={() => {
                            setExpandedCycles(prev => {
                              const next = new Set(prev)
                              if (next.has(cycle.cycleId)) next.delete(cycle.cycleId)
                              else next.add(cycle.cycleId)
                              return next
                            })
                          }}
                        >
                          <span className="flex items-center gap-2">
                            <Chevron open={isCycleExpanded} />
                            <span className="sr-only">Cycle </span>{' '}
                            <StatusBadge
                              tone={cycle.cycleId === 'unknown' ? 'muted' : isCurrentCycle ? 'info' : 'running'}
                              appearance="soft"
                            >
                              {cycleLabel}
                            </StatusBadge>
                            {' '}
                            <span className="text-xs text-gray-400">
                              {plural(fillSearchId ? cycle.sells.length : cycle.sellCount ?? cycle.sells.length, 'sell')}, {plural(cycle.buyCount, 'buy')}
                            </span>
                            {' '}
                            {cycle.minTs < Infinity && (
                              <span className="text-2xs text-gray-400 font-mono">
                                {formatDateTime(cycle.minTs, 'shortDate')}
                                {cycle.maxTs > cycle.minTs && ` – ${formatDateTime(cycle.maxTs, 'shortDate')}`}
                              </span>
                            )}
                          </span>
                          {' '}
                          <span className={`font-mono text-xs ${pnlColorClass(cycle.totalPnl)}`}>
                            {cycle.totalPnl !== 0 ? formatMoney(cycle.totalPnl, { signed: true }) : '—'}
                            {' '}
                            {cycle.totalHoldback !== 0 && <span className={cycle.totalHoldback < 0 ? 'text-amber-400' : 'text-cyan-400'}>{cycle.totalHoldback < 0 ? '−' : '+'}{formatAsset(Math.abs(cycle.totalHoldback))}</span>}
                          </span>
                        </button>
                        {cycleTxHref && (
                          <SafeLink
                            to={cycleTxHref}
                            aria-label={`View cycle ${cycleLabel} in Transactions`}
                            title={`View cycle ${cycle.cycleId} in Transactions`}
                            className="shrink-0 mr-3 px-1.5 py-0.5 rounded-sm text-xs font-medium text-blue-400 hover:text-blue-300 hover:bg-blue-500/15 hover:underline whitespace-nowrap transition-colors"
                          >
                            Transactions
                          </SafeLink>
                        )}
                      </div>
                      <CycleCostLine cost={cycleCosts.get(cycle.cycleId)} quoteCurrency={quoteCurrency} />
                      <ScrollableTableRegion id={`${disclosureId}-cycle-${encodeURIComponent(cycle.cycleId)}`} hidden={!isCycleExpanded} aria-label={`Cycle ${cycle.cycleId.replace('cycle-', '#')} scrollable table`}>
                      {isCycleExpanded && (
                        <div className="border-t border-gray-700">
                          <table className="w-full text-sm">
                            <caption className="sr-only">Cycle {cycleLabel} filled orders</caption>
                            <thead>
                              <FillsTableHeader asset={asset} />
                            </thead>
                            {cycle.sells.map(renderSellRow)}
                            <tbody>
                              {cycle.sells.length > 1 && (
                                <tr className="border-t border-gray-600 bg-gray-700/20">
                                  <td className="py-1.5 pr-1"></td>
                                  <td className="py-1.5 pr-2 text-gray-400 text-xs">Subtotal ({plural(cycle.sells.length, "sell")})</td>
                                  <td className="text-right py-1.5 pr-2 font-mono text-white text-xs">{formatAsset(cycle.totalSize)}</td>
                                  <td className="text-right py-1.5 pr-2"></td>
                                  <td className="text-right py-1.5 pr-2"></td>
                                  <td className={`text-right py-1.5 pr-2 font-mono text-xs ${pnlColorClass(cycle.totalPnl)}`}>
                                    {cycle.totalPnl !== 0 ? formatMoney(cycle.totalPnl, { signed: true }) : '—'}
                                    {cycle.totalHoldback !== 0 && <span className={`ml-1 ${cycle.totalHoldback < 0 ? 'text-amber-400' : 'text-cyan-400'}`}>{cycle.totalHoldback < 0 ? '−' : '+'}{formatAsset(Math.abs(cycle.totalHoldback))}</span>}
                                  </td>
                                  <td className="text-right py-1.5"></td>
                                </tr>
                              )}
                            </tbody>
                          </table>
                        </div>
                      )}
                      </ScrollableTableRegion>
                    </div>
                  )
                })}
              </div>
            )
          })()}
        </div>
      )}
      </>)}
    </Card>
  )
}

export default memo(FilledOrdersSection)
