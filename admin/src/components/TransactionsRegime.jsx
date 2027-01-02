import ClearableFilterInput from './ui/ClearableFilterInput'
import RetryBanner from './ui/RetryBanner'
import LoadingState from './ui/LoadingState'
import EmptyState from './ui/EmptyState'
import Card from './ui/Card'
import StatusAlert from './ui/StatusAlert'
import SafeLink from './ui/SafeLink'
import BannerStack from './ui/BannerStack'
import { useRegisterBanners } from './ui/bannerStackStore'
import ScrollableTableRegion from './ui/ScrollableTableRegion'
import { TablePaginationNav } from './ui/TablePagination'
import { quoteFormatters, formatAsset, formatDateTime } from '../utils/format.mjs'
import Button from './ui/Button'
import IconButton from './ui/IconButton'
import { inputClassName } from './ui/FormControls'
import SegmentedControl from './ui/SegmentedControl'
import { useState, useEffect, useCallback, useRef, useMemo, useId, useContext } from 'react'
import { getBaseCurrency, getQuoteCurrency } from '../utils/productId.mjs'
import { isBaseAssetFee } from '../../../shared/cycle-pairing.mjs'
import { createTransactionsReader } from '../utils/transactionsRead.mjs'
import { apiFetch } from '../utils/apiClient.js'
import { pnlColorClass } from '../utils/pnlFormat.mjs'
import useRealtimeRefresh from '../hooks/useRealtimeRefresh'
import { useFundHeaderStatus } from '../hooks/useFundStatus'
import StoppedBanner from './regime/StoppedBanner'
import { useFundConnectivity, useRegisterFundRetry } from './shell/FundConnectivityContext'
import { useRegisterFillsRefresh } from './shell/FundLedgerHealthContext'
import { formatHttpStatusError, formatOperatorErrorText } from '../utils/formatOperatorError.mjs'
import { BANNER_PRIORITY } from '../utils/bannerPriority.mjs'
import { RouterContext } from '../lib/routerContext'
import { buildFundLogsHref } from '../utils/fundLinks.mjs'
import { useToast } from './useToast'

const EMPTY_SUMMARY = { totalBuys: 0, totalSells: 0, totalAssetBought: 0, totalBtcSold: 0, totalFees: 0, totalPnL: 0, totalHoldbackBtc: 0, totalHoldbackValue: 0 }
const EMPTY_PAGE = { page: 0, pageCount: 1, total: 0, start: 0, end: 0, hasPrev: false, hasNext: false }
const VALID_SIDES = new Set(['all', 'buy', 'sell'])
const ISO_DATE_PREFIX_RE = /^\d{4}-\d{2}-\d{2}/

function readFiltersFromSearch(searchStr) {
  const params = new URLSearchParams(searchStr || '')
  const rawSide = params.get('side') || 'all'
  const side = VALID_SIDES.has(rawSide) ? rawSide : 'all'
  const rawCycle = (params.get('cycle') || '').trim()
  const cycle = rawCycle && rawCycle.length <= 200 ? rawCycle : 'all'
  const rawSearch = (params.get('search') || '').trim()
  const search = rawSearch.length <= 200 ? rawSearch : rawSearch.slice(0, 200)
  const rawFrom = (params.get('from') || '').trim()
  const from = ISO_DATE_PREFIX_RE.test(rawFrom) ? rawFrom.slice(0, 10) : ''
  const rawTo = (params.get('to') || '').trim()
  const to = ISO_DATE_PREFIX_RE.test(rawTo) ? rawTo.slice(0, 10) : ''
  return { side, cycle, search, from, to }
}

function buildSearchFromFilters(currentSearch, { side, cycle, search, from, to }) {
  const params = new URLSearchParams(currentSearch || '')
  if (side && side !== 'all') params.set('side', side)
  else params.delete('side')
  if (cycle && cycle !== 'all') params.set('cycle', cycle)
  else params.delete('cycle')
  if (search) params.set('search', search)
  else params.delete('search')
  if (from) params.set('from', from)
  else params.delete('from')
  if (to) params.set('to', to)
  else params.delete('to')
  const serialized = params.toString()
  return serialized ? `?${serialized}` : ''
}

function formatCompactId(id) {
  if (!id) return ''
  return id.length > 16 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id
}

function parseDownloadFilename(headerValue, fallback) {
  if (!headerValue) return fallback
  const match = /filename="([^"]+)"|filename=([^;\s]+)/i.exec(headerValue)
  return (match?.[1] || match?.[2] || fallback).trim()
}

function TransactionsRegime({ exchange = 'coinbase', pair, productId }) {
  const router = useContext(RouterContext)
  const { addToast } = useToast()
  const cycleFilterId = useId()
  const idSearchInputId = useId()
  const idSearchRef = useRef(null)
  const fromDateId = useId()
  const toDateId = useId()
  const exportMenuRef = useRef(null)
  const exportButtonRef = useRef(null)
  const copyTimerRef = useRef(null)
  const fund = `${exchange}:${pair || ''}`
  const selection = useMemo(() => ({ fund }), [fund])
  const initialSearchStr = router ? router.location.search : ''
  const initialFilters = useMemo(() => readFiltersFromSearch(initialSearchStr), [initialSearchStr])

  const [snapshot, setSnapshot] = useState({ fills: [], summary: EMPTY_SUMMARY, pageInfo: EMPTY_PAGE, cycleIds: [] })
  const [fillsError, setFillsError] = useState(null)
  const [exportError, setExportError] = useState(null)
  const [exportOpen, setExportOpen] = useState(false)
  const [exportingFormat, setExportingFormat] = useState(null)
  const [copiedKey, setCopiedKey] = useState(null)
  const { header, reload } = useFundHeaderStatus(exchange, pair)
  const unreachable = header.engineDown || header.statusSilent || (!header.hasStatus && Boolean(header.error))
  const { shellBannerActive } = useFundConnectivity()
  const shellHandlesOffline = shellBannerActive && unreachable
  const [loading, setLoading] = useState(true)
  const [reloading, setReloading] = useState(false)
  const [filter, setFilter] = useState(() => initialFilters.side)
  const [cycleFilter, setCycleFilter] = useState(() => initialFilters.cycle)
  const [cycleSearch, setCycleSearch] = useState(() => (initialFilters.cycle !== 'all' ? initialFilters.cycle : ''))
  const [searchQuery, setSearchQuery] = useState({ selection: null, value: '' })
  const [idSearch, setIdSearch] = useState(() => initialFilters.search)
  const [idSearchQuery, setIdSearchQuery] = useState(() => ({ selection, value: initialFilters.search }))
  const [fromDate, setFromDate] = useState(() => initialFilters.from)
  const [toDate, setToDate] = useState(() => initialFilters.to)
  const [sortField, setSortField] = useState('timestamp')
  const [sortDir, setSortDir] = useState('desc')
  const [page, setPage] = useState(0)
  const reader = useMemo(createTransactionsReader, [])
  const revision = useRef(null)
  const settledCycleSearch = searchQuery.selection === selection ? searchQuery.value : ''
  const settledIdSearch = idSearchQuery.selection === selection ? idSearchQuery.value : ''
  const activeFund = useRef(fund)
  activeFund.current = fund
  const prevFund = useRef(fund)
  const lastSyncedSearch = useRef(initialSearchStr)
  const dateRangeInvalid = Boolean(fromDate && toDate && fromDate > toDate)
  const searchPending = idSearch.trim() !== settledIdSearch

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
    const trimmed = idSearch.trim()
    if (trimmed === settledIdSearch) return undefined
    const timer = setTimeout(() => {
      setIdSearchQuery({ selection, value: trimmed })
      setPage(0)
    }, 300)
    return () => clearTimeout(timer)
  }, [idSearch, settledIdSearch, selection])

  useEffect(() => {
    if (prevFund.current === fund) return
    prevFund.current = fund
    setSnapshot({ fills: [], summary: EMPTY_SUMMARY, pageInfo: EMPTY_PAGE, cycleIds: [] })
    setFillsError(null)
    setExportError(null)
    setExportOpen(false)
    setPage(0)
    setCycleSearch('')
    setCycleFilter('all')
    setIdSearch('')
    setIdSearchQuery({ selection, value: '' })
    setFromDate('')
    setToDate('')
    revision.current = null
  }, [fund, selection])

  // Apply external URL query changes (e.g. browser back/forward or Dashboard handoff).
  const routerSearch = router?.location.search ?? null
  useEffect(() => {
    if (routerSearch === null || routerSearch === lastSyncedSearch.current) return
    lastSyncedSearch.current = routerSearch
    const next = readFiltersFromSearch(routerSearch)
    setFilter(next.side)
    setCycleFilter(next.cycle)
    setCycleSearch(next.cycle !== 'all' ? next.cycle : '')
    setIdSearch(next.search)
    setIdSearchQuery({ selection, value: next.search })
    setFromDate(next.from)
    setToDate(next.to)
    setPage(0)
  }, [routerSearch, selection])

  // Mirror active filters into URL query parameters when mounted inside BrowserRouter.
  useEffect(() => {
    if (!router) return
    const nextSearch = buildSearchFromFilters(router.location.search, {
      side: filter,
      cycle: cycleFilter,
      search: settledIdSearch,
      from: fromDate,
      to: toDate,
    })
    if (nextSearch === router.location.search) return
    lastSyncedSearch.current = nextSearch
    router.navigate(`${router.location.pathname}${nextSearch}${router.location.hash}`, { replace: true })
  }, [router, filter, cycleFilter, settledIdSearch, fromDate, toDate])

  useEffect(() => () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
  }, [])

  useEffect(() => {
    if (!exportOpen) return undefined
    const onPointerDown = (event) => {
      if (exportMenuRef.current && !exportMenuRef.current.contains(event.target)) {
        setExportOpen(false)
      }
    }
    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        setExportOpen(false)
        exportButtonRef.current?.focus()
      }
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [exportOpen])

  const fetchData = useCallback(async () => {
    if (dateRangeInvalid) {
      setLoading(false)
      setReloading(false)
      return
    }
    setReloading(true)
    const filtered = filter !== 'all' || cycleFilter !== 'all' || Boolean(settledIdSearch || fromDate || toDate)
    const query = new URLSearchParams({ pair, paged: 'true', page: String(page), pageSize: '100', side: filter, cycle: cycleFilter, sortField, sortDir, cycleOptionsPaged: 'true', cycleSearch: settledCycleSearch, cycleLimit: '100' })
    if (settledIdSearch) query.set('search', settledIdSearch)
    if (fromDate) query.set('from', fromDate)
    if (toDate) query.set('to', toDate)
    if (revision.current) query.set('revision', revision.current)
    const { owned, ok, status: fillsStatus, data: fillsData } = await reader.read({ exchange, query })
    if (!owned || activeFund.current !== fund) return
    if (ok && fillsData?.pageInfo && fillsData?.summary && Array.isArray(fillsData.fills)) {
      revision.current = fillsData.revision
      setSnapshot({ ...fillsData, filtered })
      setPage(fillsData.pageInfo.page)
      setFillsError(null)
    } else {
      setFillsError(formatOperatorErrorText(fillsData?.error, { exchange }) || formatHttpStatusError(fillsStatus, { prefix: 'Transactions unavailable' }))
    }
    setLoading(false)
    setReloading(false)
  }, [exchange, pair, fund, page, filter, cycleFilter, settledCycleSearch, settledIdSearch, fromDate, toDate, dateRangeInvalid, sortField, sortDir, reader])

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
  useRegisterFillsRefresh(fetchData)
  useRealtimeRefresh({
    events: ['regime:changed', 'regime:state', 'engine:up'],
    filter: (event) => event?.exchange === exchange && (!pair || !event.pair || event.pair === pair),
    minIntervalMs: 2000,
    refreshOnFocus: false,
    onRefresh: fetchData,
  })

  const baseCurrency = getBaseCurrency(productId || pair)
  const quoteCurrency = getQuoteCurrency(productId || pair)
  const { formatMoney, formatPrice } = quoteFormatters(quoteCurrency)
  const { fills: displayFills, cycleIds, pageInfo, summary } = snapshot
  const exportUnavailable = pageInfo.total === 0 || dateRangeInvalid || Boolean(fillsError) || searchPending
  // A live refresh only makes the open menu inert: closing it would drop keyboard focus to <body>.
  const exportDisabled = exportUnavailable || reloading
  const exportMenuVisible = exportOpen && !exportUnavailable

  // Opening the menu moves focus into it, as the More menu in LogViewer does.
  useEffect(() => {
    if (exportMenuVisible) exportMenuRef.current?.querySelector('[role="menuitem"]')?.focus()
  }, [exportMenuVisible])

  useEffect(() => {
    if (exportUnavailable) setExportOpen(false)
  }, [exportUnavailable])
  const { totalBuys, totalSells, totalAssetBought, totalBtcSold, totalFees, totalPnL, totalHoldbackBtc, totalHoldbackValue } = summary
  const handleSort = (field) => {
    setPage(0)
    if (sortField === field) setSortDir(d => d === 'asc' ? 'desc' : 'asc')
    else { setSortField(field); setSortDir('desc') }
  }

  const handleCopyId = useCallback(async (text, rowKey) => {
    if (!text) return
    const reportCopyFailure = (message) => {
      // A failed copy must not leave a stale "Copied" check on any row.
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
      setCopiedKey(null)
      addToast({ type: 'error', title: 'Copy Failed', message })
    }
    if (!navigator.clipboard?.writeText) {
      // Clipboard API is only exposed in secure contexts (HTTPS or localhost).
      reportCopyFailure('Copying needs HTTPS or localhost in this browser. Open Critical Mass from an HTTPS or localhost address to copy IDs.')
      return
    }
    try {
      await navigator.clipboard.writeText(text)
    } catch (err) {
      reportCopyFailure(err?.message || 'The ID could not be copied to the clipboard.')
      return
    }
    setCopiedKey(rowKey)
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    copyTimerRef.current = setTimeout(() => {
      setCopiedKey(null)
    }, 1500)
  }, [addToast])

  const handleExportMenuKeyDown = (event) => {
    if (event.key === 'Tab') {
      setExportOpen(false)
      return
    }
    const items = [...event.currentTarget.querySelectorAll('[role="menuitem"]')]
    const currentIndex = items.indexOf(document.activeElement)
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      items[(currentIndex + 1) % items.length]?.focus()
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      items[(currentIndex - 1 + items.length) % items.length]?.focus()
    } else if (event.key === 'Home') {
      event.preventDefault()
      items[0]?.focus()
    } else if (event.key === 'End') {
      event.preventDefault()
      items[items.length - 1]?.focus()
    }
  }

  const handleExport = useCallback(async (format) => {
    if (exportDisabled || exportingFormat) return
    setExportOpen(false)
    // The chosen item unmounts with the menu; the busy Export button keeps focus.
    exportButtonRef.current?.focus()
    setExportError(null)
    setExportingFormat(format)
    try {
      const params = new URLSearchParams({
        pair,
        format,
        side: filter,
        cycle: cycleFilter,
        sortField,
        sortDir,
      })
      if (settledIdSearch) params.set('search', settledIdSearch)
      if (fromDate) params.set('from', fromDate)
      if (toDate) params.set('to', toDate)

      const res = await apiFetch(`/api/${exchange}/regime/fills/export?${params}`)
      if (!res.ok) {
        const errBody = await res.json().catch(() => null)
        setExportError(
          formatOperatorErrorText(errBody?.error, { exchange }) ||
          formatHttpStatusError(res.status, { prefix: 'Export failed' }),
        )
        return
      }
      const blob = await res.blob()
      const fallbackName = `transactions-${exchange}-${pair || 'fund'}.${format}`
      const filename = parseDownloadFilename(res.headers?.get?.('Content-Disposition'), fallbackName)
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = filename
      document.body.appendChild(link)
      link.click()
      link.remove()
      setTimeout(() => URL.revokeObjectURL(url), 0)
    } catch (err) {
      setExportError(err?.message || 'Export failed')
    } finally {
      setExportingFormat(null)
    }
  }, [exportDisabled, exportingFormat, pair, filter, cycleFilter, sortField, sortDir, settledIdSearch, fromDate, toDate, exchange])

  // The typed ID counts too, so Reset appears before the debounce settles.
  const hasActiveFilters = filter !== 'all' || cycleFilter !== 'all' || Boolean(idSearch.trim()) || Boolean(settledIdSearch) || Boolean(fromDate) || Boolean(toDate)
  // Announce a count only once the shown page was read with filters, never the unfiltered count it replaces.
  const filterStatus = !hasActiveFilters || !snapshot.filtered || fillsError ? ''
    : pageInfo.total === 0 ? 'No transactions match the filters'
      : `${pageInfo.total} ${pageInfo.total === 1 ? 'transaction matches' : 'transactions match'} the filters`
  const resetFilters = () => {
    setFilter('all')
    setCycleFilter('all')
    setCycleSearch('')
    setIdSearch('')
    setIdSearchQuery({ selection, value: '' })
    setFromDate('')
    setToDate('')
    setExportError(null)
    setPage(0)
  }
  // Both Reset filters buttons unmount once the filters clear, so move focus to a field that stays.
  const resetFiltersAndFocus = () => {
    resetFilters()
    idSearchRef.current?.focus()
  }

  const pageBanners = useMemo(() => {
    const banners = []
    if (!shellHandlesOffline && unreachable) {
      const status = header.hasStatus
        ? { statusSilent: header.statusSilent, market: { stale: header.marketStale } }
        : null
      banners.push({
        id: 'engine-unreachable',
        priority: BANNER_PRIORITY.ENGINE_UNREACHABLE,
        label: 'Engine unreachable',
        element: <StoppedBanner status={status} unreachable onRetry={reload} />,
      })
    }
    if (header.isDryRun) {
      banners.push({
        id: 'dry-run',
        priority: BANNER_PRIORITY.DRY_RUN,
        label: 'Dry-run mode',
        element: (
          <StatusAlert tone="info" variant="banner" className="text-sm">
            Viewing dry-run simulated transactions
          </StatusAlert>
        ),
      })
    }
    return banners
  }, [shellHandlesOffline, unreachable, header.hasStatus, header.statusSilent, header.marketStale, header.isDryRun, reload])

  const registeredInParentStack = useRegisterBanners('transactions-regime', pageBanners)

  if (loading) {
    return (
      <>
        {!registeredInParentStack && <BannerStack items={pageBanners} />}
        <div className="flex items-center justify-center h-64">
          <LoadingState message="Loading regime transactions..." />
        </div>
      </>
    )
  }

  return (
    <div className="space-y-4">
      {!registeredInParentStack && <BannerStack items={pageBanners} />}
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
      {exportError && (
        <StatusAlert tone="error" variant="inline" className="text-sm">
          {formatOperatorErrorText(exportError, { exchange })}
        </StatusAlert>
      )}
      {dateRangeInvalid && (
        <StatusAlert tone="warning" variant="inline" className="text-sm">
          From date must be on or before To date.
        </StatusAlert>
      )}

      {/* Summary */}
      {pageInfo.total > 0 && (
        <Card>
          <h2 className="text-sm font-medium text-gray-400 mb-3">Summary</h2>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-sm">
            <div className="min-w-0">
              <div className="text-xs text-gray-400">Buy Orders:</div>
              <div className="mt-0.5 tabular-nums text-green-400">{totalBuys}</div>
            </div>
            <div className="min-w-0">
              <div className="text-xs text-gray-400">Sell Orders:</div>
              <div className="mt-0.5 tabular-nums text-red-400">{totalSells}</div>
            </div>
            <div className="min-w-0">
              <div className="text-xs text-gray-400">{baseCurrency} Bought:</div>
              <div className="mt-0.5 tabular-nums wrap-break-word text-white font-mono">{formatAsset(totalAssetBought)}</div>
            </div>
            <div className="min-w-0">
              <div className="text-xs text-gray-400">{baseCurrency} Sold:</div>
              <div className="mt-0.5 tabular-nums wrap-break-word text-white font-mono">{formatAsset(totalBtcSold)}</div>
            </div>
            <div className="min-w-0">
              <div className="text-xs text-gray-400">Total Fees:</div>
              <div className="mt-0.5 tabular-nums wrap-break-word text-gray-400">{formatMoney(totalFees)}</div>
            </div>
            <div className="min-w-0">
              <div className="text-xs text-gray-400">{baseCurrency} Holdback:</div>
              <div className={`mt-0.5 tabular-nums wrap-break-word font-mono ${totalHoldbackBtc < 0 ? 'text-amber-400' : 'text-cyan-400'}`} title={totalHoldbackValue == null ? undefined : `≈${formatMoney(totalHoldbackValue)}`}>
                {totalHoldbackBtc < 0 ? '−' : '+'}{formatAsset(Math.abs(totalHoldbackBtc))}
              </div>
            </div>
            <div className="min-w-0">
              <div className="text-xs text-gray-400">Holdback Value:</div>
              <div className="mt-0.5 tabular-nums wrap-break-word text-cyan-400">{totalHoldbackValue == null ? '—' : formatMoney(totalHoldbackValue)}</div>
            </div>
            <div className="min-w-0">
              <div className="text-xs text-gray-400">Total P&L:</div>
              <div className={`mt-0.5 tabular-nums wrap-break-word font-medium ${pnlColorClass(totalPnL)}`}>
                {formatMoney(totalPnL, { signed: true })}
              </div>
            </div>
          </div>
        </Card>
      )}

      {/* Filters & Export Toolbar */}
      <div className="flex flex-wrap gap-3 items-center bg-gray-800/80 border border-gray-700/80 rounded-lg px-3 py-2.5">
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

        <div className="flex items-center gap-1.5">
          <label htmlFor={idSearchInputId} className="sr-only">Order or Trade ID</label>
          <ClearableFilterInput
            ref={idSearchRef}
            id={idSearchInputId}
            aria-label="Order or Trade ID"
            maxLength={200}
            value={idSearch}
            showClear={Boolean(idSearch)}
            onChange={(value) => setIdSearch(value)}
            onClear={() => {
              setIdSearch('')
              setIdSearchQuery({ selection, value: '' })
              setPage(0)
            }}
            placeholder="Order / Trade ID"
            clearLabel="Clear Order or Trade ID filter"
            clearTitle="Clear Order or Trade ID filter"
            className="w-44"
            inputClass="font-mono min-h-11 md:pointer-fine:min-h-10"
          />
        </div>

        <form className="flex flex-wrap items-center gap-2" onSubmit={(event) => {
          event.preventDefault()
          setCycleFilter(cycleSearch.trim() || 'all')
          setPage(0)
        }}>
          <label htmlFor={cycleFilterId} className="text-xs text-gray-400">Cycle ID</label>
          <ClearableFilterInput
            id={cycleFilterId}
            list={`${cycleFilterId}-suggestions`}
            maxLength={200}
            value={cycleSearch}
            showClear={cycleFilter !== 'all'}
            onChange={(value) => {
              setCycleSearch(value)
              if (!value.trim() && cycleFilter !== 'all') {
                setCycleFilter('all')
                setPage(0)
              } else if (value === 'current' || cycleIds.includes(value)) {
                setCycleFilter(value)
                setPage(0)
              }
            }}
            onClear={() => {
              setCycleFilter('all')
              setCycleSearch('')
              setPage(0)
            }}
            placeholder="Search or enter ID"
            clearLabel="All cycles"
            clearTitle="Show all cycles"
            className="w-40"
            inputClass="min-h-11 md:pointer-fine:min-h-10"
          />
          <datalist id={`${cycleFilterId}-suggestions`}>
            <option value="current">Current cycle</option>
            {cycleIds.filter(id => id !== 'current').map(id => <option key={id} value={id} />)}
          </datalist>
          <Button type="submit" variant="secondary" size="xs" touchTarget="always" disabled={!cycleSearch.trim()}>Go to cycle</Button>
          <span role="status" className="sr-only">
            {cycleFilter === 'all' ? 'Showing all cycles' : `Showing cycle ${cycleFilter}`}
          </span>
        </form>

        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
          <div className="inline-flex items-center gap-1.5">
            <label htmlFor={fromDateId} className="text-xs text-gray-400 shrink-0">From</label>
            <input
              id={fromDateId}
              type="date"
              aria-label="From date"
              aria-invalid={dateRangeInvalid || undefined}
              value={fromDate}
              max={toDate || undefined}
              onChange={(event) => {
                setFromDate(event.target.value)
                setPage(0)
              }}
              className={`${inputClassName('compact')} font-mono text-xs min-h-11 md:pointer-fine:min-h-10`}
            />
          </div>
          <div className="inline-flex items-center gap-1.5">
            <label htmlFor={toDateId} className="text-xs text-gray-400 shrink-0">To</label>
            <input
              id={toDateId}
              type="date"
              aria-label="To date"
              aria-invalid={dateRangeInvalid || undefined}
              value={toDate}
              min={fromDate || undefined}
              onChange={(event) => {
                setToDate(event.target.value)
                setPage(0)
              }}
              className={`${inputClassName('compact')} font-mono text-xs min-h-11 md:pointer-fine:min-h-10`}
            />
          </div>
        </div>

        {hasActiveFilters && (
          <Button
            variant="secondary"
            size="compact-xs"
            onClick={resetFiltersAndFocus}
          >
            Reset filters
          </Button>
        )}

        <div className="ml-auto flex items-center gap-3 text-gray-400 text-sm">
          <span role="status" className="sr-only">
            {filterStatus}
          </span>
          {reloading && (
            <LoadingState as="span" message="Updating..." className="text-xs" />
          )}
          <span className="tabular-nums whitespace-nowrap">{pageInfo.total} transactions</span>
          <div ref={exportMenuRef} className="relative">
            <Button
              variant="secondary"
              size="compact-xs"
              aria-haspopup="menu"
              ref={exportButtonRef}
              aria-expanded={exportMenuVisible}
              loading={Boolean(exportingFormat)}
              loadingLabel={exportingFormat ? `Exporting ${exportingFormat.toUpperCase()}…` : undefined}
              disabled={exportUnavailable}
              aria-disabled={reloading}
              onClick={() => setExportOpen(open => !open)}
              className="gap-1.5 border border-blue-500/40 text-blue-300"
            >
              <span>Export</span>
              <span aria-hidden="true" className="text-2xs">▾</span>
            </Button>
            {exportMenuVisible && (
              <div
                role="menu"
                aria-label="Export transactions"
                onKeyDown={handleExportMenuKeyDown}
                className="absolute right-0 mt-1.5 w-48 rounded-lg bg-gray-800 border border-gray-600 py-1 shadow-lg z-30"
              >
                <Button
                  role="menuitem"
                  variant="ghost"
                  size="compact-xs"
                  aria-disabled={reloading}
                  onClick={() => handleExport('csv')}
                  className="w-full justify-start rounded-none text-gray-200 hover:text-white"
                >
                  Export CSV ({pageInfo.total} {pageInfo.total === 1 ? 'row' : 'rows'})
                </Button>
                <Button
                  role="menuitem"
                  variant="ghost"
                  size="compact-xs"
                  aria-disabled={reloading}
                  onClick={() => handleExport('json')}
                  className="w-full justify-start rounded-none text-gray-200 hover:text-white"
                >
                  Export JSON ({pageInfo.total} {pageInfo.total === 1 ? 'row' : 'rows'})
                </Button>
              </div>
            )}
          </div>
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
                  <th
                    scope="col"
                    aria-sort={sortField === 'timestamp' ? (sortDir === 'asc' ? 'ascending' : 'descending') : undefined}
                  >
                    {/* eslint-disable-next-line no-restricted-syntax -- sort header */}
                    <button
                      type="button"
                      onClick={() => handleSort('timestamp')}
                      className="flex min-h-10 w-full items-center gap-1 px-4 py-3 hover:bg-gray-600 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-400"
                    >
                      Time
                      {sortField === 'timestamp' && (
                        <span aria-hidden="true">{sortDir === 'asc' ? '↑' : '↓'}</span>
                      )}
                    </button>
                  </th>
                  <th scope="col" className="px-4 py-3 font-semibold whitespace-nowrap">
                    Order / Trade ID
                  </th>
                  {[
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
                  {displayFills.map((fill, i) => {
                    const rowKey = `${fill.tradeId || fill.orderId}-${pageInfo.start + i}`
                    const displayId = fill.orderId || fill.tradeId || ''
                    const idTooltip = fill.orderId && fill.tradeId && fill.orderId !== fill.tradeId
                      ? `Order: ${fill.orderId}\nTrade: ${fill.tradeId}`
                      : displayId
                    const isCopied = copiedKey === rowKey
                    const logsHref = displayId ? buildFundLogsHref(exchange, pair || productId, { q: displayId }) : null
                    const cycleValue = fill.cycleId || 'current'
                    const isCycleActive = cycleFilter === cycleValue
                    return (
                    <tr key={rowKey} className="border-t border-gray-700 hover:bg-gray-700/50">
                      <td className="px-4 py-3 text-gray-400 whitespace-nowrap font-mono text-xs">
                        {formatDateTime(fill.timestamp, 'localStamp')}
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        {displayId ? (
                          <div className="inline-flex items-center gap-1.5">
                            <span className="font-mono text-xs text-gray-200" title={idTooltip}>
                              {formatCompactId(displayId)}
                            </span>
                            <IconButton
                              label={isCopied ? `Copied ${displayId}` : `Copy ID ${displayId}`}
                              title={isCopied ? 'Copied!' : `Copy ${displayId}`}
                              variant="quiet"
                              size="xs"
                              onClick={() => handleCopyId(displayId, rowKey)}
                              className={isCopied ? 'text-green-400' : 'text-gray-400 hover:text-white'}
                            >
                              {isCopied ? '✓' : '⧉'}
                            </IconButton>
                            {logsHref && (
                              <SafeLink
                                to={logsHref}
                                aria-label={`View engine logs for ${displayId}`}
                                title={`View engine logs for ${displayId}`}
                                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-sm text-xs font-medium text-blue-400 hover:text-blue-300 hover:bg-blue-500/15 hover:underline whitespace-nowrap transition-colors"
                              >
                                <span>Logs</span>
                                <svg aria-hidden="true" className="w-3 h-3 shrink-0" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24">
                                  <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
                                  <polyline points="15 3 21 3 21 9" />
                                  <line x1="10" x2="21" y1="14" y2="3" />
                                </svg>
                              </SafeLink>
                            )}
                          </div>
                        ) : (
                          <span className="text-gray-400">—</span>
                        )}
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <Button
                          type="button"
                          variant={isCycleActive ? 'soft-primary' : 'secondary'}
                          size="pill"
                          aria-pressed={isCycleActive}
                          aria-label={isCycleActive ? `Clear cycle filter ${cycleValue}` : `Filter by cycle ${cycleValue}`}
                          title={isCycleActive ? `Clear cycle filter (${cycleValue})` : `Filter by cycle ${cycleValue}`}
                          onClick={() => {
                            if (isCycleActive) {
                              setCycleFilter('all')
                              setCycleSearch('')
                            } else {
                              setCycleFilter(cycleValue)
                              setCycleSearch(cycleValue)
                            }
                            setPage(0)
                          }}
                          className={isCycleActive
                            ? 'rounded-full! px-2.5 font-mono gap-1.5 bg-blue-500/15 text-blue-300 hover:bg-blue-500/25 border border-blue-500/80'
                            : 'rounded-full! px-2.5 font-mono gap-1.5 bg-gray-800 text-gray-300 hover:text-white border border-gray-700 hover:border-gray-500'}
                        >
                          <span>{cycleValue}</span>
                          {isCycleActive && <span aria-hidden="true" className="text-blue-300 font-sans text-xs leading-none">×</span>}
                        </Button>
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
                    )
                  })}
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
                onAction={resetFiltersAndFocus}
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
    </div>
  )
}

export default TransactionsRegime
