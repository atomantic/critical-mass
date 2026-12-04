import RetryBanner from './ui/RetryBanner'
import LoadingState from './ui/LoadingState'
import { formatUsd, formatPrice, formatAsset, formatDateTime } from '../utils/format.mjs'
import Button from './ui/Button'
import { memo, useState, useCallback, useMemo, useRef } from 'react'
import { plural } from '../utils/plural.mjs'
import { getBaseCurrency, getQuoteCurrency } from '../utils/productId.mjs'
import { pairQuery as buildPairQuery } from '../utils/api'
import { apiGet } from '../utils/apiClient'
import { pnlColorClass, signedPrefix } from '../utils/pnlFormat.mjs'
import { useOwnedResource } from '../hooks/useOwnedResource'
import { useFundStatus } from '../hooks/useFundStatus'
import StoppedBanner from './regime/StoppedBanner'

// The localStamp text, split so a narrow phone column breaks between date and time
// instead of inside either.
const Stamp = ({ ts }) => {
  const stamp = formatDateTime(ts, 'localStamp')
  return <><span className="whitespace-nowrap">{stamp.slice(0, 10)}</span>{' '}<span className="whitespace-nowrap">{stamp.slice(11)}</span></>
}

const CycleFillDetails = memo(function CycleFillDetails({ rows, isActive, fillCount }) {
  const [expanded, setExpanded] = useState(isActive)
  if (!rows) return <p className="mt-3 text-xs text-gray-400">Fill details outside the recent history window.</p>
  return (
    <details open={isActive} onToggle={event => setExpanded(event.currentTarget.open)}
      className="mt-3 pt-3 border-t border-gray-700">
      <summary className="cursor-pointer text-sm">Fill details</summary>
      {expanded && <>
        {fillCount > rows.length && <p className="text-xs text-gray-400 mb-2">Recent fill details shown; cycle totals include all fills.</p>}
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="text-gray-400">
                <th className="text-left pb-1 pr-2">Time</th>
                <th className="text-left pb-1">Side</th>
                <th className="text-right pb-1">Size</th>
                <th className="text-right pb-1">Price</th>
                <th className="text-right pb-1">Value</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((fill, idx) => (
                <tr key={idx} className="border-t border-gray-700/50">
                  <td className="py-1 pr-2 text-gray-400">
                    <Stamp ts={fill.timestamp} />
                  </td>
                  <td className={`py-1 ${fill.side === 'buy' ? 'text-green-400' : 'text-red-400'}`}>
                    {fill.side.toUpperCase()}
                  </td>
                  <td className="py-1 text-right font-mono">{formatAsset(fill.size)}</td>
                  <td className="py-1 text-right">{formatPrice(fill.price)}</td>
                  <td className="py-1 text-right">{formatUsd(fill.quoteAmount || fill.size * fill.price)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </>}
    </details>
  )
})

function CostBasisRegime({ exchange = 'coinbase', pair, productId }) {
  const { status, unreachable, reload } = useFundStatus(exchange, pair)
  const currentPrice = status?.market?.lastPrice || 0

  const pairQuery = buildPairQuery(pair)
  const fundKey = `${exchange}${pairQuery}`

  // Send the last revision so an unchanged response stays cheap. The cache is
  // keyed by fund, so a read for another fund never reuses this one's revision.
  const lastRead = useRef({ key: null, aggregates: null })
  const readCycles = useCallback(async options => {
    const known = lastRead.current.key === fundKey ? lastRead.current.aggregates : null
    const conditionalQuery = known?.revision ? `&revision=${encodeURIComponent(known.revision)}` : ''
    const result = await apiGet(`/api/${exchange}/regime/fills/cycles${pairQuery}${conditionalQuery}`, options)
    if (!result.ok) return { ok: false, error: result.status ? `Fill cycles fetch failed: HTTP ${result.status}` : result.error }
    const fillsData = result.data
    if (fillsData.unchanged) {
      if (!known || fillsData.revision !== known.revision) {
        return { ok: false, error: 'Fill cycles returned an invalid unchanged revision' }
      }
      return { ok: true, data: known }
    }
    return { ok: true, data: fillsData }
  }, [exchange, pairQuery, fundKey])

  // One read, then re-read when this fund's orders, cycles or state change (#1880).
  const { data: fillAggregates, error: readError, loading: reading, reload: fetchData } = useOwnedResource(readCycles, {
    key: fundKey,
    errorMessage: 'Failed to load regime cost basis',
    // Only an owned (not superseded) response may update the revision cache.
    onData: data => { lastRead.current = { key: fundKey, aggregates: data } },
    events: ['regime:changed', 'regime:state'],
    filter: (event) => event?.exchange === exchange && (!pair || !event.pair || event.pair === pair),
    minIntervalMs: 2000,
  })
  // A failed refresh keeps the last good snapshot and is flagged stale instead.
  const error = fillAggregates ? null : readError
  const stale = Boolean(fillAggregates && readError)
  // Only the first read of a fund shows the full-page loading state; refreshes keep the snapshot.
  const loading = reading && !fillAggregates && !readError
  const fillsByCycle = useMemo(() => {
    const grouped = new Map()
    for (const fill of fillAggregates?.detailFills ?? []) {
      if (fill.side !== 'buy' && fill.side !== 'sell') continue
      const id = fill.cycleId || 'current'
      if (!grouped.has(id)) grouped.set(id, [])
      grouped.get(id).push(fill)
    }
    for (const rows of grouped.values()) rows.sort((a, b) => a.timestamp - b.timestamp)
    return grouped
  }, [fillAggregates?.detailFills])
  const cycles = fillAggregates?.cycles ?? []

  const statusBanner = <StoppedBanner status={status} unreachable={unreachable} onRetry={reload} />
  if (error) {
    return (
      <>
        {statusBanner}
        <RetryBanner variant="page" className="h-64" message={<>Error: {error}</>} onRetry={fetchData} size="md" />
      </>
    )
  }

  if (loading) {
    return (
      <>
        {statusBanner}
        <div className="flex items-center justify-center h-64">
          <LoadingState message="Loading regime cost basis..." />
        </div>
      </>
    )
  }

  const position = status?.position || {}
  const isDryRun = status?.isDryRun
  const baseCurrency = getBaseCurrency(productId || pair)
  const quoteCurrency = getQuoteCurrency(productId || pair)

  // Calculate totals
  const totalAsset = position.totalAsset || 0
  const totalCostBasis = position.totalCostBasis || 0
  const avgCost = position.avgCostBasis || 0
  const currentValue = totalAsset * currentPrice
  // The server values the held position once; the page never recomputes it.
  const unrealizedPnL = position.unrealizedPnL || 0
  const unrealizedPnLPercent = totalCostBasis > 0 ? (unrealizedPnL / totalCostBasis) * 100 : 0
  const { realizedReturn = 0, totalReturn = 0, reservesValue = 0, priceUnknown } = status?.apy || {}
  const assetReserves = position.realizedAssetPnL || 0

  return (
    <div className="min-w-0 space-y-6">
      {statusBanner}
      {/* Stale/Error Notice */}
      {stale && (
        <div className="bg-yellow-900/30 border border-yellow-600 rounded-lg p-3 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <span className="text-yellow-400">Data is stale. Waiting for the next successful refresh...</span>
          <Button
            onClick={fetchData}
            variant="warning" size="sm" className="self-start sm:self-auto"
          >
            Refresh Now
          </Button>
        </div>
      )}

      {/* Current Price Banner */}
      <div className="bg-gray-800 rounded-lg p-4 flex flex-col gap-4 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
        <div className="min-w-0 flex-1">
          <span className="block text-gray-400 wrap-break-word">Current {baseCurrency} Price:</span>
          <span className="block text-3xl font-bold wrap-break-word">{formatPrice(currentPrice)}</span>
        </div>
        <div className="min-w-0 flex-1">
          <span className="block text-gray-400 wrap-break-word">Avg Cost Basis:</span>
          <span className="block text-2xl font-semibold wrap-break-word">{formatPrice(avgCost)}</span>
        </div>
        {isDryRun && (
          <span className="self-start shrink-0 px-3 py-1 bg-purple-900/50 border border-purple-500 text-purple-400 text-sm rounded-sm sm:self-auto">
            Dry-Run Mode
          </span>
        )}
      </div>

      {/* Summary Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {/* Asset Position */}
        <div className="min-w-0 bg-gray-800 rounded-lg p-4">
          <h3 className="min-w-0 wrap-break-word text-lg font-semibold text-orange-400 mb-3">{baseCurrency} Position</h3>
          <div className="space-y-2">
            <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
              <span className="min-w-0 wrap-break-word text-gray-400">Total {baseCurrency}:</span>
              <span className="min-w-0 max-w-full wrap-break-word text-right font-mono">{formatAsset(totalAsset)}</span>
            </div>
            <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
              <span className="min-w-0 wrap-break-word text-gray-400">Cost Basis:</span>
              <span className="min-w-0 max-w-full wrap-break-word text-right">{formatUsd(totalCostBasis)}</span>
            </div>
            <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
              <span className="min-w-0 wrap-break-word text-gray-400">Current Value:</span>
              <span className="min-w-0 max-w-full wrap-break-word text-right">{formatUsd(currentValue)}</span>
            </div>
            <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1 border-t border-gray-700 pt-2 mt-2">
              <span className="min-w-0 wrap-break-word text-gray-400">Unrealized P&L:</span>
              <span className={`min-w-0 max-w-full wrap-break-word text-right ${pnlColorClass(unrealizedPnL)}`}>
                {formatUsd(unrealizedPnL, { signed: true })}
                <span className="text-sm ml-1">({signedPrefix(unrealizedPnLPercent)}{unrealizedPnLPercent.toFixed(2)}%)</span>
              </span>
            </div>
          </div>
        </div>

        {/* Asset Reserves (Holdback) */}
        <div className="min-w-0 bg-gray-800 rounded-lg p-4">
          <h3 className="min-w-0 wrap-break-word text-lg font-semibold text-cyan-400 mb-3">{baseCurrency} Reserves</h3>
          <div className="space-y-2">
            <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
              <span className="min-w-0 wrap-break-word text-gray-400">Amount:</span>
              <span className="min-w-0 max-w-full wrap-break-word text-right font-mono">{formatAsset(assetReserves)} {baseCurrency}</span>
            </div>
            <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
              <span className="min-w-0 wrap-break-word text-gray-400">Current Value:</span>
              <span className="min-w-0 max-w-full wrap-break-word text-right">{priceUnknown ? <span className="text-amber-400">Price unavailable</span> : formatUsd(reservesValue)}</span>
            </div>
            <div className="flex flex-wrap text-sm text-gray-400 pt-2">
              <span className="min-w-0 wrap-break-word">Accumulated from holdback on profitable cycles</span>
            </div>
          </div>
        </div>

        {/* Realized USD */}
        <div className="min-w-0 bg-gray-800 rounded-lg p-4">
          <h3 className="min-w-0 wrap-break-word text-lg font-semibold text-green-400 mb-3">Realized USD</h3>
          <div className="space-y-2">
            <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
              <span className="min-w-0 wrap-break-word text-gray-400">{quoteCurrency} Profit:</span>
              <span className={`min-w-0 max-w-full wrap-break-word text-right text-2xl font-bold ${pnlColorClass(realizedReturn)}`}>
                {formatUsd(realizedReturn, { signed: true })}
              </span>
            </div>
            <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
              <span className="min-w-0 wrap-break-word text-gray-400">Cycles Completed:</span>
              <span className="min-w-0 max-w-full wrap-break-word text-right font-mono">{position.cyclesCompleted || 0}</span>
            </div>
          </div>
        </div>

        {/* Combined Value */}
        <div className="min-w-0 bg-gray-800 rounded-lg p-4">
          <h3 className="min-w-0 wrap-break-word text-lg font-semibold text-purple-400 mb-3">Total Value</h3>
          <div className="space-y-2">
            <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
              <span className="min-w-0 wrap-break-word text-gray-400">Position + Reserves:</span>
              <span className="min-w-0 max-w-full wrap-break-word text-right font-mono">{formatAsset(totalAsset + assetReserves)} {baseCurrency}</span>
            </div>
            <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
              <span className="min-w-0 wrap-break-word text-gray-400">Combined Value:</span>
              <span className="min-w-0 max-w-full wrap-break-word text-right text-xl font-semibold">{priceUnknown ? <span className="text-amber-400">Price unavailable</span> : formatUsd(currentValue + reservesValue)}</span>
            </div>
            <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1 border-t border-gray-700 pt-2 mt-2">
              <span className="min-w-0 wrap-break-word text-gray-400">Total Return:</span>
              <span className={`min-w-0 max-w-full wrap-break-word text-right ${priceUnknown ? 'text-amber-400' : pnlColorClass(totalReturn)}`}>
                {priceUnknown ? 'Price unavailable' : formatUsd(totalReturn, { signed: true })}
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Cycle History */}
      <div className="min-w-0 bg-gray-800 rounded-lg p-4">
        <h3 className="text-lg font-semibold mb-4">Cycle-Based Cost Breakdown</h3>
        {fillAggregates?.cyclesTruncated && <p className="text-sm text-gray-400 mb-3">Showing the latest {cycles.length} of {fillAggregates.cycleCount} cycles. Position totals include all history.</p>}
        {cycles.length === 0 ? (
          <div className="text-center text-gray-400 py-8">
            No cycle data available. Start the regime engine to begin trading.
          </div>
        ) : (
          <div className="space-y-4">
            {cycles.map(cycle => {
              const isActive = cycle.cycleId === (status?.activeCycleId ?? position.activeCycleId)
              const cyclePnL = cycle.totalPnl
              const avgEntry = cycle.totalBought > 0 ? cycle.totalCost / cycle.totalBought : 0
              const avgExit = cycle.totalSold > 0 ? cycle.totalProceeds / cycle.totalSold : 0

              return (
                <div key={cycle.cycleId} className="min-w-0 border border-gray-700 rounded-lg p-4">
                  <div className="flex flex-wrap items-start justify-between gap-2 mb-3">
                    <div className="min-w-0 flex-1 flex flex-wrap items-center gap-3">
                      <span className={`px-2 py-1 rounded text-xs ${
                        isActive
                          ? 'bg-blue-900/50 text-blue-400'
                          : cycle.totalSold > 0
                            ? 'bg-green-900/50 text-green-400'
                            : 'bg-yellow-900/50 text-yellow-400'
                      }`}>
                        {isActive ? `Current Cycle (${cycle.cycleId})` : cycle.cycleId === 'current' ? 'Unassigned fills' : cycle.cycleId}
                      </span>
                      <span className="min-w-0 wrap-break-word text-sm text-gray-400">
                        {plural(cycle.entryCount, "buy fill")}, {plural(cycle.exitCount, "sell fill")}
                      </span>
                    </div>
                    {cycle.exitCount > 0 && (
                      <span className={`min-w-0 wrap-break-word text-sm ${pnlColorClass(cyclePnL)}`}>
                        Realized USD: {formatUsd(cyclePnL, { signed: true })}
                      </span>
                    )}
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 text-sm">
                    <div className="min-w-0">
                      <span className="block text-gray-400">Bought:</span>
                      <span className="block min-w-0 wrap-break-word font-mono">{formatAsset(cycle.totalBought)} {baseCurrency}</span>
                    </div>
                    <div className="min-w-0">
                      <span className="block text-gray-400">Cost:</span>
                      <span className="block min-w-0 wrap-break-word">{formatUsd(cycle.totalCost)}</span>
                    </div>
                    <div className="min-w-0">
                      <span className="block text-gray-400">Avg Entry:</span>
                      <span className="block min-w-0 wrap-break-word">{formatPrice(avgEntry)}</span>
                    </div>
                    {cycle.totalSold > 0 && (
                      <div className="min-w-0">
                        <span className="block text-gray-400">Avg Exit:</span>
                        <span className="block min-w-0 wrap-break-word">{formatPrice(avgExit)}</span>
                      </div>
                    )}
                  </div>

                  <CycleFillDetails rows={fillsByCycle.get(cycle.cycleId)} isActive={isActive}
                    fillCount={cycle.entryCount + cycle.exitCount} />
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* Explanation */}
      <div className="min-w-0 bg-gray-800/50 rounded-lg p-4 text-sm text-gray-400">
        <h4 className="font-semibold text-gray-300 mb-2">Understanding Regime Cost Basis</h4>
        <ul className="list-disc list-inside space-y-1">
          <li><strong>Cycle-based</strong>: Each trading cycle (entry to TP fill) is tracked separately</li>
          <li><strong>Position</strong>: Current {baseCurrency} held from active entries</li>
          <li><strong>{baseCurrency} Reserves</strong>: Accumulated holdback from profitable take-profit fills</li>
          <li><strong>Realized USD</strong>: {quoteCurrency} profit from completed cycles</li>
          <li><strong>Total Value</strong>: Position and reserves valued at the current price</li>
        </ul>
      </div>
    </div>
  )
}

export default CostBasisRegime
