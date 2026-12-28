import { inputClassName } from './ui/FormControls'
import RetryBanner from './ui/RetryBanner'
import LoadingState from './ui/LoadingState'
import EmptyState from './ui/EmptyState'
import Card from './ui/Card'
import StatusBadge from './ui/StatusBadge'
import ScrollableTableRegion from './ui/ScrollableTableRegion'
import { TablePaginationNav } from './ui/TablePagination'
import { quoteFormatters, formatAsset, formatDateTime } from '../utils/format.mjs'
import Button from './ui/Button'
import SegmentedControl from './ui/SegmentedControl'
import { useState, useEffect, useCallback, useRef, useMemo, useId } from 'react'
import { getBaseCurrency, getQuoteCurrency } from '../utils/productId.mjs'
import { isBaseAssetFee } from '../../../shared/cycle-pairing.mjs'
import ReconcileLedgerDrawer from './regime/ReconcileLedgerDrawer'
import { needsAttention } from './manual-trades/tradeRules'
import { apiGet } from '../utils/apiClient'
import { pairQuery as buildPairQuery } from '../utils/api'
import { useOwnedResource } from '../hooks/useOwnedResource'
import { useToast } from './useToast'
import { createTransactionsReader } from '../utils/transactionsRead.mjs'
import { pnlColorClass } from '../utils/pnlFormat.mjs'
import useRealtimeRefresh from '../hooks/useRealtimeRefresh'
import { useFundHeaderStatus } from '../hooks/useFundStatus'
import StoppedBanner from './regime/StoppedBanner'
import { useFundConnectivity, useRegisterFundRetry } from './shell/FundConnectivityContext'
import { formatOperatorErrorText } from '../utils/formatOperatorError.mjs'

const EMPTY_SUMMARY = { totalBuys: 0, totalSells: 0, totalAssetBought: 0, totalBtcSold: 0, totalFees: 0, totalPnL: 0, totalHoldbackBtc: 0, totalHoldbackValue: 0 }
const EMPTY_PAGE = { page: 0, pageCount: 1, total: 0, start: 0, end: 0, hasPrev: false, hasNext: false }

function TransactionsRegime({ exchange = 'coinbase', pair, productId }) {
  const cycleFilterId = useId()
  const [snapshot, setSnapshot] = useState({ fills: [], summary: EMPTY_SUMMARY, pageInfo: EMPTY_PAGE, cycleIds: [] })
  const [fillsError, setFillsError] = useState(null)
  const { header, reload } = useFundHeaderStatus(exchange, pair)
  const unreachable = header.engineDown || header.statusSilent || (!header.hasStatus && Boolean(header.error))
  const { shellBannerActive } = useFundConnectivity()
  const shellHandlesOffline = shellBannerActive && unreachable
  const [loading, setLoading] = useState(true)
  const [reloading, setReloading] = useState(false)
  const [filter, setFilter] = useState('all')
  const [cycleFilter, setCycleFilter] = useState('all')
  const [cycleSearch, setCycleSearch] = useState('')
  const [searchQuery, setSearchQuery] = useState({ selection: null, value: '' })
  const [sortField, setSortField] = useState('timestamp')
  const [sortDir, setSortDir] = useState('desc')
  const [page, setPage] = useState(0)
  const [reconcileOpen, setReconcileOpen] = useState(false)
  const { addToast } = useToast()
  const pairQuery = buildPairQuery(pair)
  const manualTradesUrl = `/api/${exchange}/regime/manual-trades${pairQuery}`
  const manualTradesResource = useOwnedResource(async (options) => {
    const result = await apiGet(manualTradesUrl, options)
    return result.ok && Array.isArray(result.data?.trades)
      ? { ok: true, data: result.data }
      : { ok: false, error: result.error }
  }, { key: manualTradesUrl, errorMessage: 'Failed to load manual trades' })
  const manualTradesNeedAttention = Boolean(
    manualTradesResource.data?.trades?.some(t => needsAttention(t) || t.status === 'tp_pending'),
  )
  const handleManualTradesChange = useCallback((nextData) => {
    if (nextData) manualTradesResource.setData(() => nextData)
  }, [manualTradesResource])
  const openReconcileDrawer = useCallback(() => setReconcileOpen(true), [])
  const closeReconcileDrawer = useCallback(() => setReconcileOpen(false), [])
  const reader = useMemo(createTransactionsReader, [])
  const revision = useRef(null)
  const fund = `${exchange}:${pair || ''}`
  const selection = useMemo(() => ({ fund }), [fund])
  const settledCycleSearch = searchQuery.selection === selection ? searchQuery.value : ''
  const activeFund = useRef(fund)
  activeFund.current = fund

  // Coalesce typing before reading the ledger; a new fund never inherits an
  // earlier fund's settled search or a pending search timer.
  useEffect(() => {
    if (cycleSearch === settledCycleSearch) return undefined
    const timer = setTimeout(() => {
      setSearchQuery({ selection, value: cycleSearch })
    }, 300)
    return () => clearTimeout(timer)
  }, [cycleSearch, settledCycleSearch, selection])

  useEffect(() => {
    setSnapshot({ fills: [], summary: EMPTY_SUMMARY, pageInfo: EMPTY_PAGE, cycleIds: [] })
    setFillsError(null)
    setPage(0)
    setCycleSearch('')
    setCycleFilter('all')
    revision.current = null
  }, [fund])

  const fetchData = useCallback(async () => {
    setReloading(true)
    const query = new URLSearchParams({ pair, paged: 'true', page: String(page), pageSize: '100', side: filter, cycle: cycleFilter, sortField, sortDir, cycleOptionsPaged: 'true', cycleSearch: settledCycleSearch, cycleLimit: '100' })
    if (revision.current) query.set('revision', revision.current)
    const { owned, ok, status: fillsStatus, data: fillsData } = await reader.read({ exchange, query })
    if (!owned || activeFund.current !== fund) return
    if (ok && fillsData?.pageInfo && fillsData?.summary && Array.isArray(fillsData.fills)) {
      revision.current = fillsData.revision
      setSnapshot(fillsData)
      setPage(fillsData.pageInfo.page)
      setFillsError(null)
    } else {
      setFillsError(fillsData?.error || (fillsStatus
        ? `Transactions unavailable (HTTP ${fillsStatus})`
        : 'Transactions unavailable: request failed'))
    }
    setLoading(false)
    setReloading(false)
  }, [exchange, pair, fund, page, filter, cycleFilter, settledCycleSearch, sortField, sortDir, reader])

  // Only the first read gates the page. A page/filter/sort change or a poll
  // keeps the current view mounted: the gate would unmount Manual Trades and
  // discard its scan results and any half-filled import or recovery form.
  // One read per page/filter/sort, then re-read when this fund's orders, cycles
  // or engine state change on the gateway, not on a timer (#1880).
  useEffect(() => {
    fetchData()
    return () => reader.invalidate()
  }, [fetchData, reader])
  useRegisterFundRetry(fetchData)
  useRealtimeRefresh({
    events: ['regime:changed', 'regime:state'],
    filter: (event) => event?.exchange === exchange && (!pair || !event.pair || event.pair === pair),
    minIntervalMs: 2000,
    refreshOnFocus: false,
    onRefresh: fetchData,
  })

  const baseCurrency = getBaseCurrency(productId || pair)
  const quoteCurrency = getQuoteCurrency(productId || pair)
  const { formatMoney, formatPrice } = quoteFormatters(quoteCurrency)
  const { fills: displayFills, cycleIds, pageInfo, summary } = snapshot
  const { totalBuys, totalSells, totalAssetBought, totalBtcSold, totalFees, totalPnL, totalHoldbackBtc, totalHoldbackValue } = summary
  const handleSort = (field) => {
    setPage(0)
    if (sortField === field) setSortDir(d => d === 'asc' ? 'desc' : 'asc')
    else { setSortField(field); setSortDir('desc') }
  }

  const hasActiveFilters = filter !== 'all' || cycleFilter !== 'all'
  const resetFilters = () => {
    setFilter('all')
    setCycleFilter('all')
    setCycleSearch('')
    setPage(0)
  }

  const status = header.hasStatus ? { statusSilent: header.statusSilent, market: { stale: header.marketStale } } : null
  const statusBanner = shellHandlesOffline ? null : <StoppedBanner status={status} unreachable={unreachable} onRetry={reload} />
  if (loading) {
    return (
      <>
        {statusBanner}
        <div className="flex items-center justify-center h-64">
          <LoadingState message="Loading regime transactions..." />
        </div>
      </>
    )
  }

  return (
    <div className="space-y-4">
      {fillsError && !shellHandlesOffline && (
        <RetryBanner
          variant="inline"
          tone="warning"
          message={formatOperatorErrorText(fillsError, { exchange })}
          onRetry={() => fetchData()}
          retrying={reloading}
          size="xs"
        />
      )}
      {statusBanner}
      {header.isDryRun && (
        <div className="bg-purple-900/30 border border-purple-700/50 rounded-lg p-3 text-sm text-purple-400">
          Viewing dry-run simulated transactions
        </div>
      )}

      {/* Header Action Row */}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button
          type="button"
          onClick={openReconcileDrawer}
          variant="secondary"
          size="xs"
          className="gap-2"
        >
          <span>Reconcile Ledger</span>
          {manualTradesNeedAttention && (
            <span className="inline-flex items-center">
              <span aria-hidden="true" className="w-2 h-2 bg-yellow-400 rounded-full animate-pulse" />
              <span className="sr-only">Manual trades need attention</span>
            </span>
          )}
        </Button>
      </div>

      {/* Summary */}
      {pageInfo.total > 0 && (
        <Card>
          <h2 className="text-sm font-medium text-gray-400 mb-3">Summary</h2>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-sm">
            <div>
              <span className="text-gray-400">Buy Orders:</span>
              <span className="ml-2 text-green-400">{totalBuys}</span>
            </div>
            <div>
              <span className="text-gray-400">Sell Orders:</span>
              <span className="ml-2 text-red-400">{totalSells}</span>
            </div>
            <div>
              <span className="text-gray-400">{baseCurrency} Bought:</span>
              <span className="ml-2 text-white font-mono">{formatAsset(totalAssetBought)}</span>
            </div>
            <div>
              <span className="text-gray-400">{baseCurrency} Sold:</span>
              <span className="ml-2 text-white font-mono">{formatAsset(totalBtcSold)}</span>
            </div>
            <div>
              <span className="text-gray-400">Total Fees:</span>
              <span className="ml-2 text-gray-400">{formatMoney(totalFees)}</span>
            </div>
            <div>
              <span className="text-gray-400">{baseCurrency} Holdback:</span>
              <span className={`ml-2 font-mono ${totalHoldbackBtc < 0 ? 'text-amber-400' : 'text-cyan-400'}`} title={totalHoldbackValue == null ? undefined : `≈${formatMoney(totalHoldbackValue)}`}>
                {totalHoldbackBtc < 0 ? '−' : '+'}{formatAsset(Math.abs(totalHoldbackBtc))}
              </span>
            </div>
            <div>
              <span className="text-gray-400">Holdback Value:</span>
              <span className="ml-2 text-cyan-400">{totalHoldbackValue == null ? '—' : formatMoney(totalHoldbackValue)}</span>
            </div>
            <div>
              <span className="text-gray-400">Total P&L:</span>
              <span className={`ml-2 font-medium ${pnlColorClass(totalPnL)}`}>
                {formatMoney(totalPnL, { signed: true })}
              </span>
            </div>
          </div>
        </Card>
      )}

      {/* Filters */}
      <div className="flex flex-wrap gap-4 items-center">
        <SegmentedControl
          label="Filter transactions by side"
          value={filter}
          onChange={(nextFilter) => { setFilter(nextFilter); setPage(0) }}
          options={[
            { value: 'all', label: 'All' },
            { value: 'buy', label: 'Buys' },
            { value: 'sell', label: 'Sells' },
          ]}
          activeVariant="primary"
          inactiveVariant="secondary"
          size="sm"
        />

        <form className="flex flex-wrap items-center gap-2" onSubmit={(event) => {
          event.preventDefault()
          setCycleFilter(cycleSearch.trim() || 'all')
          setPage(0)
        }}>
          <label htmlFor={cycleFilterId} className="text-sm text-gray-400">Cycle ID</label>
          <input
            id={cycleFilterId}
            list={`${cycleFilterId}-suggestions`}
            maxLength={200}
            value={cycleSearch}
            onChange={e => {
              const value = e.target.value
              setCycleSearch(value)
              if (value === 'current' || cycleIds.includes(value)) {
                setCycleFilter(value)
                setPage(0)
              }
            }}
            placeholder="Search or enter ID"
            className={`${inputClassName('compact')} min-h-10 w-44`}
          />
          <datalist id={`${cycleFilterId}-suggestions`}>
            <option value="current">Current cycle</option>
            {cycleIds.filter(id => id !== 'current').map(id => <option key={id} value={id} />)}
          </datalist>
          <Button type="submit" variant="secondary" size="xs" touchTarget="always" disabled={!cycleSearch.trim()}>Go to cycle</Button>
          {cycleFilter !== 'all' && (
            <Button type="button" variant="secondary" size="xs" touchTarget="always" onClick={() => {
              setCycleFilter('all')
              setCycleSearch('')
              setPage(0)
            }}>All cycles</Button>
          )}
          <span role="status" className="text-sm text-gray-400">
            {cycleFilter === 'all' ? 'Showing all cycles' : `Showing cycle ${cycleFilter}`}
          </span>
        </form>

        <div className="ml-auto flex items-center gap-3 text-gray-400 text-sm">
          {reloading && (
            <LoadingState as="span" message="Updating..." className="text-xs" />
          )}
          <span>{pageInfo.total} transactions</span>
        </div>
      </div>

      {/* Table */}
      <div className="bg-gray-800 rounded-lg overflow-hidden">
        {(displayFills.length > 0 || pageInfo.total > 0) && (
          <ScrollableTableRegion aria-label="Transactions">
            <table className="w-full text-sm">
              <caption className="sr-only">Transactions</caption>
              <thead>
                <tr className="bg-gray-700 text-gray-300 text-left">
                  {[
                    { key: 'timestamp', label: 'Time' },
                    { key: 'cycleId', label: 'Cycle' },
                    { key: 'side', label: 'Side' },
                    { key: 'size', label: `Size (${baseCurrency})` },
                    { key: 'price', label: 'Price' },
                    { key: 'quoteAmount', label: 'Value' },
                    { key: 'fee', label: 'Fee' },
                    { key: 'holdbackAsset', label: 'Holdback' },
                    { key: 'pnl', label: 'P&L' },
                  ].map(col => (
                    <th
                      key={col.key}
                      scope="col"
                      aria-sort={sortField === col.key ? (sortDir === 'asc' ? 'ascending' : 'descending') : undefined}
                    >
                      {/* eslint-disable-next-line no-restricted-syntax -- sort header */}
                      <button
                        type="button"
                        onClick={() => handleSort(col.key)}
                        className="flex min-h-10 w-full items-center gap-1 px-4 py-3 hover:bg-gray-600 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-400"
                      >
                        {col.label}
                        {sortField === col.key && (
                          <span aria-hidden="true">{sortDir === 'asc' ? '↑' : '↓'}</span>
                        )}
                      </button>
                    </th>
                  ))}
                </tr>
              </thead>
              {displayFills.length > 0 && (
                <tbody className={reloading ? 'opacity-60 transition-opacity' : 'transition-opacity'}>
                  {displayFills.map((fill, i) => (
                    <tr key={`${fill.tradeId || fill.orderId}-${pageInfo.start + i}`} className="border-t border-gray-700 hover:bg-gray-700/50">
                      <td className="px-4 py-3 text-gray-400">
                        {formatDateTime(fill.timestamp, 'localStamp')}
                      </td>
                      <td className="px-4 py-3">
                        <StatusBadge
                          tone={!fill.cycleId || fill.cycleId === 'current' ? 'info' : 'muted'}
                          appearance="soft"
                        >
                          {fill.cycleId || 'current'}
                        </StatusBadge>
                      </td>
                      <td className={`px-4 py-3 font-medium ${
                        fill.side === 'buy' ? 'text-green-400' : 'text-red-400'
                      }`}>
                        {fill.side.toUpperCase()}
                      </td>
                      <td className="px-4 py-3 font-mono">
                        {formatAsset(fill.size)}
                      </td>
                      <td className="px-4 py-3">
                        {formatPrice(fill.price)}
                      </td>
                      <td className="px-4 py-3">
                        {formatMoney(fill.quoteAmount || fill.size * fill.price)}
                      </td>
                      <td className="px-4 py-3 text-gray-400">
                        {isBaseAssetFee(fill, baseCurrency)
                          ? `${formatAsset(Math.abs(fill.netFee ?? fill.fee ?? 0))} ${baseCurrency}`
                          : formatMoney(fill.netFee ?? fill.fee ?? 0)}
                      </td>
                      <td className="px-4 py-3">
                        {fill.holdbackAsset !== null ? (
                          <span
                            className={fill.holdbackAsset < 0 ? 'text-amber-400' : 'text-cyan-400'}
                            title={fill.holdbackValue == null ? undefined : fill.holdbackAsset < 0 ? `Sold beyond the body's holdings — drawn from reserves (≈${formatMoney(fill.holdbackValue)})` : `≈${formatMoney(fill.holdbackValue)}`}
                          >
                            {fill.holdbackAsset < 0 ? '−' : '+'}{formatAsset(Math.abs(fill.holdbackAsset))}
                          </span>
                        ) : (
                          <span className="text-gray-400">—</span>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        {fill.pnl !== null ? (
                          <span className={pnlColorClass(fill.pnl)}>
                            {formatMoney(fill.pnl, { signed: true })}
                          </span>
                        ) : (
                          <span className="text-gray-400">—</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              )}
            </table>
          </ScrollableTableRegion>
        )}
        {displayFills.length === 0 && (
          shellHandlesOffline && fillsError ? (
            <div className="px-4 py-8 text-center text-sm text-gray-400">
              No cached transactions available while the engine is offline.
            </div>
          ) : !fillsError ? (
            reloading ? (
              <div className="px-4 py-8 flex justify-center">
                <LoadingState message="Updating transactions..." className="text-sm" />
              </div>
            ) : hasActiveFilters ? (
              <EmptyState
                title="No transactions match this filter."
                actionLabel="Reset filters"
                onAction={resetFilters}
              />
            ) : (
              <EmptyState
                title="No transactions found. Start the regime engine to begin trading."
              />
            )
          ) : null
        )}
        {pageInfo.total > 0 && (
          <div className="px-4 py-3 border-t border-gray-700">
            <TablePaginationNav
              caption="Transactions"
              page={pageInfo.page}
              setPage={setPage}
              pageCount={pageInfo.pageCount}
              from={Math.max(0, (pageInfo.start ?? 1) - 1)}
              visibleLength={pageInfo.start != null && pageInfo.end != null ? Math.max(0, pageInfo.end - pageInfo.start + 1) : snapshot.fills.length}
              total={pageInfo.total}
              showPageCount
              showWhenSinglePage
              className="mt-0 justify-between"
            />
          </div>
        )}
      </div>

      <ReconcileLedgerDrawer
        open={reconcileOpen}
        onClose={closeReconcileDrawer}
        exchange={exchange}
        pair={pair || productId}
        asset={baseCurrency}
        quoteCurrency={quoteCurrency}
        isDryRun={Boolean(header.isDryRun)}
        fetchStatus={reload}
        fetchFills={fetchData}
        addToast={addToast}
        onManualTradesChange={handleManualTradesChange}
      />
    </div>
  )
}

export default TransactionsRegime
