import LoadingState from '../ui/LoadingState'
import EmptyState from '../ui/EmptyState'
import { DARK_TEXT_TOKENS } from '../ui/contrastTokens.mjs'
import { plural } from '../../utils/plural.mjs'
import { quoteFormatters, formatAsset, formatDuration } from '../../utils/format.mjs'
import IconButton from '../ui/IconButton'
import InfoTooltip from '../ui/InfoTooltip'
import SafeLink from '../ui/SafeLink'
import ScrollableTableRegion from '../ui/ScrollableTableRegion'
import { Chevron } from '../ui/CollapsibleSection'
import { Fragment, memo, useId, useMemo, useState } from 'react'
import { buildFundLogsHref, buildFundTransactionsHref } from '../../utils/fundLinks.mjs'
import { buildOpenOrderRelationIndex, deriveOpenOrderRows, isEntryOrderType, isTpOrderType, isUncoveredBodyRow } from '../../utils/openOrderRelations.mjs'
import { TIERS as CELESTIAL_TIERS, formatTierTooltip } from '../../../../shared/celestial-tiers.mjs'
import { formatTimestamp } from './regimeFormat'
import { pnlColorClass } from '../../utils/pnlFormat.mjs'
import TargetModeBadge from './TargetModeBadge'
import { useNow } from '../../hooks/useNow'

export const REGIME_ORDER_TOUCH_TARGET = 'min-h-11 min-w-11 inline-flex items-center justify-center regime-order-touch-target'

/** Live-counting order age; ticks on its own so the memoized table never re-renders for it. */
function OrderAge({ placedAt }) {
  const now = useNow()
  return formatDuration(now - placedAt)
}

/**
 * RegimeDashboard "Open Orders" tables (sell/TP orders with their related buys,
 * then entry orders). Owns its own row-expansion state and displays the
 * estimates from the fund status.
 *
 * `liveFills` must be the UNFILTERED fill ledger: which buys a resting TP
 * covers must not change with the Filled Orders "current cycle" toggle (#700).
 */
function OpenOrdersTable({
  pendingOrdersList,
  fillsLoading = false,
  liveFills,
  openFillsTruncated,
  dryRunFilled,
  isDryRun,
  celestialBodies,
  bodyBuys,
  asset,
  isRunning,
  openSearchId,
  onClearSearch,
  setTpEditModal,
  setRollUpConfirm,
  setSplitTp,
  quoteCurrency = 'USD',
  exchange,
  pair,
}) {
  const { formatMoney, formatPrice } = quoteFormatters(quoteCurrency)
  const renderOrderIdLinks = (orderId) => {
    if (!orderId) return null
    const txHref = buildFundTransactionsHref(exchange, pair, { search: orderId })
    const logsHref = buildFundLogsHref(exchange, pair, { q: orderId })
    if (!txHref || !logsHref) return orderId
    return (
      <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
        <SafeLink
          to={txHref}
          title={`View transactions for ${orderId}`}
          className="text-blue-400 hover:text-blue-300 hover:underline"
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
  const disclosureId = useId()
  const [expandedOrders, setExpandedOrders] = useState(new Set())
  // Historical fill scans depend only on the fill snapshot, never on the ~1s status tick.
  const relationIndex = useMemo(
    () => buildOpenOrderRelationIndex({ fills: liveFills, dryRunFilled, isDryRun }),
    [liveFills, dryRunFilled, isDryRun],
  )
  const bodyLookup = useMemo(() => new Map(celestialBodies.map(b => [b.tpOrderId, b])), [celestialBodies])

  // Row relations (which buys a TP covers) come from the fill ledger, so hold
  // the table back until the first fills read lands rather than show partial rows.
  if (fillsLoading && !isDryRun) {
    return <LoadingState message="Loading open orders…" className="text-sm text-center py-4" />
  }

  if (pendingOrdersList.length === 0 && celestialBodies.every(b => b.tpOrderId)) {
    return <EmptyState title="No open orders" className="py-4" />
  }

  const renderTpEditBtn = (order, mode) => {
    const isBodyTp = order.type === 'body_tp' || order.type === 'satellite_tp'
    if (!isBodyTp || !isRunning) return null
    const bd = bodyLookup.get(order.orderId)
    if (!bd) return null
    return (
      <IconButton
        label={mode === 'pct' ? `Edit TP percentage for ${bd.id.slice(-8)}` : `Edit TP price for ${bd.id.slice(-8)}`}
        title="Edit TP target"
        variant="quiet" size="xs" touchTarget="always" className={`${REGIME_ORDER_TOUCH_TARGET} ml-1 leading-none`}
        onClick={(e) => {
          e.stopPropagation()
          setTpEditModal({ bodyId: bd.id, currentTpPct: order.tpPercent, currentPrice: order.price, avgPrice: bd.avgPrice, bodyLabel: bd.id.slice(-8), targetMode: bd.targetMode, inputValue: String(order.tpPercent ?? ''), priceValue: String(order.price ?? ''), mode })
        }}
      >
        ✎
      </IconButton>
    )
  }

  const toggleOrder = (orderId) => {
    setExpandedOrders(prev => {
      const next = new Set(prev)
      if (next.has(orderId)) next.delete(orderId)
      else next.add(orderId)
      return next
    })
  }

  const ordersWithCalcs = deriveOpenOrderRows(pendingOrdersList, {
    bodyLookup, index: relationIndex, bodies: celestialBodies, bodyBuys,
  })

  // Find highest body TP price for roll-up button visibility
  const bodyTpOrders = ordersWithCalcs.filter(o => o.type === 'body_tp' || o.type === 'satellite_tp')
  const highestBodyTpPrice = bodyTpOrders.reduce((max, o) => Math.max(max, o.price || 0), 0)

  const trimmedSearch = openSearchId.trim()
  const openFilter = trimmedSearch.toLowerCase()
  const matchesOpenSearch = (order) => {
    if (!openFilter) return true
    if (order.orderId?.toLowerCase().includes(openFilter)) return true
    if (order.relatedBuys?.some(b => b.orderId?.toLowerCase().includes(openFilter))) return true
    return false
  }
  const isEntry = (o) => isEntryOrderType(o.type)
  const isUncovered = isUncoveredBodyRow
  // Uncovered bodies ignore the ID filter: a warning must not be filtered away.
  const sellRows = ordersWithCalcs.filter(o => !isEntry(o) && (isUncovered(o) || matchesOpenSearch(o)))
  const sellOrders = sellRows.filter(o => !isUncovered(o))
  const uncoveredCount = sellRows.length - sellOrders.length
  const entryOrders = ordersWithCalcs.filter(o => isEntry(o) && matchesOpenSearch(o))

  // Always mounted, in the same spot on every branch, so a filter result is announced.
  const openFilterCount = sellRows.length + entryOrders.length
  const openFilterStatus = !trimmedSearch ? '' : openFilterCount === 0 ? 'No matching orders' : plural(openFilterCount, 'matching order')

  if (sellRows.length === 0 && entryOrders.length === 0) {
    if (trimmedSearch) {
      return (
        <div>
          <span role="status" className="sr-only">{openFilterStatus}</span>
          <EmptyState
            title={`No open orders matching "${trimmedSearch}"`}
            description="Try a different order ID or clear the filter to view all open orders."
            actionLabel={onClearSearch ? 'Clear filter' : undefined}
            onAction={onClearSearch}
            className="py-6"
          />
        </div>
      )
    }
    return <EmptyState title="No open orders" className="py-4" />
  }

  // Sell order totals (resting orders only)
  const totalSellSize = sellOrders.reduce((sum, o) => sum + (o.size || 0), 0)
  const avgSellCostBasis = totalSellSize > 0 && sellOrders.every(o => Number.isFinite(o.estCostBasis))
    ? sellOrders.reduce((sum, o) => sum + o.estCostBasis, 0) / totalSellSize
    : null
  const totalSellValue = sellOrders.reduce((sum, o) => sum + (o.size || 0) * (o.price || 0), 0)
  const totalSellPnl = sellOrders.reduce((sum, o) => sum + (o.estPnl || 0), 0)
  const hasPnl = sellOrders.some(o => Number.isFinite(o.estPnl))
  const totalSellFees = sellOrders.reduce((sum, o) => sum + (o.estSellFee || 0), 0)
  const totalHoldback = sellOrders.reduce((sum, o) => sum + (o.estHoldback || 0), 0)
  const totalHoldbackValue = sellOrders.reduce((sum, o) => sum + (o.estHoldback * o.price || 0), 0)
  const hasHoldback = sellOrders.some(o => Number.isFinite(o.estHoldback))

  return (
    <div>
      <span role="status" className="sr-only">{openFilterStatus}</span>
      {openFillsTruncated && <p className="text-xs text-gray-400 mb-2">Open order buy details exceed the display limit; estimates use position and order data.</p>}
      <div className="space-y-4">
      {/* Sell Orders Table */}
      {sellRows.length > 0 && (
      <div>
        <div className="text-xs text-gray-400 mb-1">
          {sellOrders.length > 0 && plural(sellOrders.length, 'sell order')}
          {sellOrders.length > 0 && uncoveredCount > 0 && ' · '}
          {uncoveredCount > 0 && <span className="text-red-400">{plural(uncoveredCount, 'body', 'bodies')} without a sell order</span>}
        </div>
        <ScrollableTableRegion aria-label="Open sell orders">
        <table className="w-full text-sm">
        <caption className="sr-only">Open sell orders</caption>
        <thead>
          <tr className="text-gray-400 text-xs border-b border-gray-700">
            <th scope="col" className="text-left py-2 pr-1 w-6"><span className="sr-only">Details</span></th>
            <th scope="col" className="text-left py-2 pr-2">Order ID</th>
            <th scope="col" aria-labelledby={`${disclosureId}-type`} className="text-left py-2 pr-2">
              <span className="inline-flex items-center gap-0.5">
                <span id={`${disclosureId}-type`}>Type</span>
                <InfoTooltip
                  tip="Take-profit sell order (TP). A tier badge is the size tier of the body it closes, with details on its own button."
                  label="Take-profit order details"
                  width="w-72"
                  className="ml-0"
                />
              </span>
            </th>
            <th scope="col" className="text-right py-2 pr-2">TP%</th>
            <th scope="col" className="text-right py-2 pr-2">Size ({asset})</th>
            <th scope="col" aria-labelledby={`${disclosureId}-price`} className="text-right py-2 pr-2">
              <span className="inline-flex items-center justify-end gap-0.5">
                <span id={`${disclosureId}-price`}>Price</span>
                <InfoTooltip
                  tip="When shown, the avg. line under a price is the average cost basis of the buys under that order."
                  label="Average cost basis details"
                  width="w-72"
                  className="ml-0"
                />
              </span>
            </th>
            <th scope="col" className="text-right py-2 pr-2">Value</th>
            <th scope="col" className="text-right py-2 pr-2">Est. P&L</th>
            <th scope="col" className="text-right py-2 pr-2">Holdback</th>
            <th scope="col" className="text-right py-2 pr-2">Age</th>
            <th scope="col" className="py-2 w-6"><span className="sr-only">Actions</span></th>
          </tr>
        </thead>
          {sellRows.map((order) => {
            const isExpanded = expandedOrders.has(order.orderId)
            const detailsId = `${disclosureId}-open-${encodeURIComponent(order.orderId)}`
            const isTp = isTpOrderType(order.type)
            const hasBuys = order.buyCount > 0

            return (
              <Fragment key={order.orderId}>
                <tbody>
                <tr className="border-b border-gray-700/50 hover:bg-gray-700/30">
                  <td className="py-2 pr-1 text-gray-400 text-xs">
                    {isTp && hasBuys ? (
                      // eslint-disable-next-line no-restricted-syntax -- row expander
                      <button type="button" aria-label={`Buy details for open order ${order.orderId}`}
                        aria-expanded={isExpanded} aria-controls={detailsId}
                        className="min-h-11 min-w-11 inline-flex items-center justify-center rounded-sm focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-cyan-400"
                        onClick={() => toggleOrder(order.orderId)}>
                        <Chevron open={isExpanded} />
                      </button>
                    ) : null}
                  </td>
                  <td className="py-2 pr-2 font-mono text-gray-400 text-xs whitespace-nowrap">
                    {isUncovered(order) ? `Body ${order.orderId.slice(-8)}` : renderOrderIdLinks(order.orderId)}
                    {hasBuys && <span className="text-gray-400 ml-1">({plural(order.buyCount, 'buy')})</span>}
                  </td>
                  <td className="py-2 pr-2">
                    {(() => {
                      const bodyInfo = isTp ? bodyLookup.get(order.orderId) : null;
                      const tier = bodyInfo?.tier || order.bodyTier || (order.type === 'satellite_tp' ? 'satellite' : null);
                      const tierStyles = {
                        satellite:  { bg: 'bg-gray-700/60',    text: 'text-gray-300' },
                        asteroid:   { bg: 'bg-amber-900/40',   text: 'text-amber-600' },
                        moon:       { bg: 'bg-slate-600/50',   text: 'text-slate-300' },
                        planet:     { bg: 'bg-blue-900/50',    text: 'text-blue-400' },
                        sun:        { bg: 'bg-amber-900/50',   text: 'text-amber-400' },
                        hypergiant: { bg: 'bg-purple-900/50',  text: 'text-purple-400' },
                        nebula:     { bg: 'bg-cyan-900/50',    text: 'text-cyan-400' },
                        galaxy:     { bg: 'bg-pink-900/50',    text: 'text-pink-400' },
                        black_hole: { bg: 'bg-red-900/50',     text: 'text-red-400' },
                      };
                      if (tier && tierStyles[tier]) {
                        const s = tierStyles[tier];
                        const tierDef = CELESTIAL_TIERS.find(t => t.name === tier);
                        const emoji = order.tierEmoji || bodyInfo?.emoji || '🛰️';
                        const tierName = tierDef?.label || tier.replace('_', ' ');
                        return (
                          <span className="inline-flex items-center gap-0.5 whitespace-nowrap">
                            <span className={`px-1.5 py-0.5 rounded-sm text-xs ${s.bg} ${s.text}`}>
                              <span aria-hidden="true">{emoji}</span>
                              <span className="sr-only">{tierName}</span>
                            </span>
                            <InfoTooltip
                              tip={formatTierTooltip(tierDef)}
                              label={`${tierName} tier details`}
                              width="w-72"
                              className="ml-0"
                            />
                          </span>
                        );
                      }
                      return (
                        <span className="inline-flex items-center gap-0.5 whitespace-nowrap">
                          <span className="px-1.5 py-0.5 rounded-sm text-xs bg-cyan-900/50 text-cyan-400">TP</span>
                        </span>
                      );
                    })()}
                  </td>
                  <td className="text-right py-2 pr-2 font-mono text-xs text-cyan-400">
                    <span className="inline-flex items-center gap-1 justify-end">
                      {order.tpPercent ? `${order.tpPercent}%` : '—'}
                      {renderTpEditBtn(order, 'pct')}
                    </span>
                  </td>
                  <td className="text-right py-2 pr-2 font-mono text-white">
                    {formatAsset(order.size)}
                    {order.filledSize > 0 && (
                      <span className="inline-flex items-center gap-0.5 ml-1 whitespace-nowrap">
                        <span className="px-1 py-0.5 rounded-sm text-2xs bg-orange-900/50 text-orange-400">
                          {formatAsset(order.filledSize)} filled
                        </span>
                        <InfoTooltip
                          tip={`${formatAsset(order.filledSize)} of ${formatAsset(order.size)} filled`}
                          label={`Partial fill details for ${order.orderId}`}
                          className="ml-0"
                        />
                      </span>
                    )}
                  </td>
                  <td className="text-right py-2 pr-2 font-mono text-white">
                    <span className="inline-flex items-center gap-1 justify-end">
                      {isUncovered(order) ? <span className="text-red-400">No sell order</span> : formatPrice(order.price)}
                      <TargetModeBadge body={bodyLookup.get(order.orderId)} />
                      {renderTpEditBtn(order, 'price')}
                    </span>
                    {order.estCostBasis > 0 && order.size > 0 && (
                      <div className="inline-flex items-center justify-end gap-0.5 text-2xs text-amber-400 whitespace-nowrap">
                        <span>avg. {formatPrice(order.estCostBasis / order.size)}</span>
                      </div>
                    )}
                  </td>
                  <td className="text-right py-2 pr-2 font-mono text-gray-300 text-xs">
                    {isUncovered(order) ? '—' : formatMoney(order.size * order.price)}
                  </td>
                  <td className={`text-right py-2 pr-2 font-mono text-xs ${Number.isFinite(order.estPnl) ? (pnlColorClass(order.estPnl)) : 'text-gray-400'}`}>
                    <span className="inline-flex items-center justify-end gap-0.5 whitespace-nowrap">
                      <span>{Number.isFinite(order.estPnl) ? formatMoney(order.estPnl, { signed: true }) : '—'}</span>
                      {order.estSellFee ? (
                        <InfoTooltip
                          tip={`After est. sell fee: ${formatMoney(order.estSellFee, { decimals: 4 })}`}
                          label={`Estimated sell fee details for ${order.orderId}`}
                          className="ml-0"
                        />
                      ) : null}
                    </span>
                  </td>
                  <td className="text-right py-2 pr-2 font-mono text-xs text-cyan-400">
                    {Number.isFinite(order.estHoldback) ? (
                      <span className="inline-flex items-center justify-end gap-0.5 whitespace-nowrap">
                        <span>+{formatAsset(order.estHoldback)}</span>
                        <InfoTooltip
                          tip={`Estimated holdback value: ≈${formatMoney(order.estHoldback * order.price)}`}
                          label={`Holdback value details for ${order.orderId}`}
                          className="ml-0"
                        />
                      </span>
                    ) : '—'}
                  </td>
                  <td className="text-right py-2 pr-2 font-mono text-gray-400 text-xs">
                    {isUncovered(order) ? '—' : <OrderAge placedAt={order.placedAt} />}
                  </td>
                  <td className="py-2 text-center whitespace-nowrap">
                    {(() => {
                      const isBodyTp = order.type === 'body_tp' || order.type === 'satellite_tp'
                      const hasPartialFill = order.filledSize > 0
                      const bodyData = bodyLookup.get(order.orderId)
                      if (!isBodyTp || !isRunning || hasPartialFill || !bodyData) return null
                      const bodyLabel = `${bodyData.id?.slice(-8)} (${formatMoney(bodyData.costBasis, { decimals: 0 })})`
                      const canSplit = setSplitTp && bodyData.buyOrderCount >= 2
                      const canRollUp = celestialBodies.length >= 2 && order.price < highestBodyTpPrice
                      const targetBody = canRollUp
                        ? celestialBodies
                          .filter(b => b.tpPrice > (bodyData.tpPrice || order.price))
                          .sort((a, b) => a.tpPrice - b.tpPrice)[0]
                        : null
                      // A partially filled target cannot be merged into.
                      // Look up unfiltered: an active order-ID search must not hide the target's fill state.
                      const targetOrder = targetBody ? ordersWithCalcs.find(o => o.orderId === targetBody.tpOrderId) : null
                      const showRollUp = Boolean(targetBody) && !(targetOrder?.filledSize > 0)
                      const tgtLabel = targetBody ? `${targetBody.id?.slice(-8)} (${formatMoney(targetBody.costBasis, { decimals: 0 })})` : ''
                      return (
                        <>
                          {canSplit && (
                            <IconButton
                              label={`Split TP ${bodyLabel} into two`}
                              title="Split into two TPs"
                              variant="quiet-blue" size="xs" touchTarget="always" className={REGIME_ORDER_TOUCH_TARGET}
                              onClick={(e) => {
                                e.stopPropagation()
                                setSplitTp({ bodyId: bodyData.id, bodyLabel: bodyData.id.slice(-8) })
                              }}
                            >
                              ✂
                            </IconButton>
                          )}
                          {showRollUp && (
                            <IconButton
                              label={`Roll up ${bodyLabel} into ${tgtLabel}`}
                              title={`Roll up into ${tgtLabel}`}
                              variant="quiet-warning" size="xs" touchTarget="always" className={REGIME_ORDER_TOUCH_TARGET}
                              onClick={(e) => {
                                e.stopPropagation()
                                setRollUpConfirm({ bodyId: bodyData.id, bodyLabel, targetLabel: tgtLabel })
                              }}
                            >
                              ↑
                            </IconButton>
                          )}
                        </>
                      )
                    })()}
                  </td>
                </tr>
                </tbody>
                <tbody id={detailsId} hidden={!isExpanded}>
                {/* Buy sub-rows */}
                {isExpanded && order.buysUnread && (
                  <tr className="border-b border-gray-700/30 bg-gray-700/20">
                    <td className="py-1 pr-1"></td>
                    <td colSpan={10} className="py-1 pl-4 text-xs text-gray-400">Buy rows are not loaded yet.</td>
                  </tr>
                )}
                {isExpanded && order.relatedBuys.map((buy, idx) => (
                  <tr key={`${order.orderId}-buy-${buy.orderId}-${idx}`} className="border-b border-gray-700/30 bg-gray-700/20">
                    <td className="py-1 pr-1"></td>
                    <td className="py-1 pr-2 font-mono text-xs text-gray-400 pl-4 whitespace-nowrap">
                      <span className={`${DARK_TEXT_TOKENS.greenAccent} mr-1`}>BUY</span>
                      {renderOrderIdLinks(buy.orderId)}
                    </td>
                    <td className="py-1 pr-2"></td>
                    <td className="py-1 pr-2"></td>
                    <td className="text-right py-1 pr-2 font-mono text-xs text-gray-300">
                      {formatAsset(buy.assetQty)}
                    </td>
                    <td className="text-right py-1 pr-2 font-mono text-xs text-gray-300">
                      {formatPrice(buy.price)}
                    </td>
                    <td className="text-right py-1 pr-2 font-mono text-xs text-gray-400">
                      {formatMoney(buy.sizeUsdc)}
                    </td>
                    <td className="py-1 pr-2"></td>
                    <td className="py-1 pr-2"></td>
                    <td className="text-right py-1 font-mono text-xs text-gray-400">
                      {formatTimestamp(buy.filledAt)}
                    </td>
                    <td className="py-1"></td>
                  </tr>
                ))}
                </tbody>
              </Fragment>
            )
          })}
        {sellOrders.length > 0 && (
        <tfoot>
          <tr className="border-t border-gray-600 text-xs font-semibold">
            <td className="py-2 pr-1"></td>
            <td className="py-2 pr-2 text-gray-400">Totals</td>
            <td className="py-2 pr-2"></td>
            <td className="py-2 pr-2"></td>
            <td className="text-right py-2 pr-2 font-mono text-white">{formatAsset(totalSellSize)}</td>
            <td className="text-right py-2 pr-2">
              <div className="text-gray-400">Avg. cost basis</div>
              <div className="font-mono text-white">
                {avgSellCostBasis === null ? '—' : formatPrice(avgSellCostBasis)}
              </div>
            </td>
            <td className="text-right py-2 pr-2 font-mono text-gray-300">{formatMoney(totalSellValue)}</td>
            <td className={`text-right py-2 pr-2 font-mono ${hasPnl ? (pnlColorClass(totalSellPnl)) : 'text-gray-400'}`}>
              <span className="inline-flex items-center justify-end gap-0.5 whitespace-nowrap">
                <span>{hasPnl ? formatMoney(totalSellPnl, { signed: true }) : '—'}</span>
                {totalSellFees ? (
                  <InfoTooltip
                    tip={`After est. sell fees: ${formatMoney(totalSellFees, { decimals: 4 })}`}
                    label="Total estimated sell fees details"
                    className="ml-0"
                  />
                ) : null}
              </span>
            </td>
            <td className="text-right py-2 pr-2 font-mono text-cyan-400">
              {hasHoldback ? (
                <span className="inline-flex items-center justify-end gap-0.5 whitespace-nowrap">
                  <span>+{formatAsset(totalHoldback)}</span>
                  <InfoTooltip
                    tip={`Estimated total holdback value: ≈${formatMoney(totalHoldbackValue)}`}
                    label="Total holdback value details"
                    className="ml-0"
                  />
                </span>
              ) : '—'}
            </td>
            <td className="py-2 pr-2"></td>
            <td className="py-2"></td>
          </tr>
        </tfoot>
        )}
      </table>
      </ScrollableTableRegion>
      </div>
      )}

      {/* Entry Orders Table */}
      {entryOrders.length > 0 && (
      <div>
        <div className="text-xs text-gray-400 mb-1">{plural(entryOrders.length, 'entry order')}</div>
        <ScrollableTableRegion aria-label="Open entry orders"><table className="w-full text-sm">
        <caption className="sr-only">Open entry orders</caption>
        <thead>
          <tr className="text-gray-400 text-xs border-b border-gray-700">
            <th scope="col" className="text-left py-2 pr-2">Order ID</th>
            <th scope="col" className="text-right py-2 pr-2">Size ({asset})</th>
            <th scope="col" className="text-right py-2 pr-2">Price</th>
            <th scope="col" className="text-right py-2 pr-2">Value</th>
            <th scope="col" className="text-right py-2 pr-2">Age</th>
          </tr>
        </thead>
        <tbody>
          {entryOrders.map((order) => (
            <tr key={order.orderId} className="border-b border-gray-700/50 hover:bg-gray-700/30">
              <td className="py-2 pr-2 font-mono text-gray-400 text-xs whitespace-nowrap">{renderOrderIdLinks(order.orderId)}</td>
              <td className="text-right py-2 pr-2 font-mono text-white">{formatAsset(order.size)}</td>
              <td className="text-right py-2 pr-2 font-mono text-white">
                {formatPrice(order.price)}
              </td>
              <td className="text-right py-2 pr-2 font-mono text-gray-300 text-xs">
                {formatMoney(order.size * order.price)}
              </td>
              <td className="text-right py-2 pr-2 font-mono text-gray-400 text-xs"><OrderAge placedAt={order.placedAt} /></td>
            </tr>
          ))}
        </tbody>
      </table></ScrollableTableRegion>
      </div>
      )}
      </div>
    </div>
  )
}

export default memo(OpenOrdersTable)
