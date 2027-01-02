import RetryBanner from './ui/RetryBanner'
import LoadingState from './ui/LoadingState'
import PanelErrorBoundary from './ui/PanelErrorBoundary'
import PageHeader from './ui/PageHeader'
import Card from './ui/Card'
import StatusBadge from './ui/StatusBadge'
import { getEngineStatusBadge, HEALTH_BADGE_TONES, REGIME_BADGE_TONES } from './ui/statusBadgeTones.mjs'
import { DARK_TEXT_TOKENS } from './ui/contrastTokens.mjs'
import { plural } from '../utils/plural.mjs'
import { formatQuote, formatAsset, quoteFormatters } from '../utils/format.mjs'
import Button from './ui/Button'
import ConfirmDialog from './ui/ConfirmDialog'
import EmptyState from './ui/EmptyState'
import { FormCheckbox } from './ui/FormControls'
import StatusAlert from './ui/StatusAlert'
import { TOUCH_TARGET_RESET } from './ui/touchTarget'
import { memo, Suspense, useState, useEffect, useEffectEvent, useCallback, useContext, useLayoutEffect, useMemo, useRef } from 'react'
import { lazyRetry } from '../lib/lazyRetry'
import { Link } from '../lib/router'
import { RouterContext } from '../lib/routerContext'
import { getRealtimeClient, subscribeToReconnect } from '../lib/realtime'
import { ExternalLink } from './icons'
import { updateFundStatus, useFundStatus } from '../hooks/useFundStatus'
import { fieldValue } from '../utils/regimeFieldValue.mjs'
import { getBaseCurrency, getQuoteCurrency } from '../utils/productId.mjs'
import ClosedFundCard from './ClosedFundCard'
import FleetBulkActionBar from './FleetBulkActionBar'
import FleetEngineActions from './FleetEngineActions'
import FleetTriageToolbar from './FleetTriageToolbar'
import FleetComparisonTable from './FleetComparisonTable'
import { useToast } from './useToast'
import { pairQuery as buildPairQuery } from '../utils/api'
import { apiPost, describeMutationFailure } from '../utils/apiClient'
import { EXCHANGE_ICONS, EXCHANGE_COLORS, formatExchangeName } from './exchangeStyles'
import { REGIME_COLORS, HEALTH_COLORS } from './regime/regimeStyles'
import { apyLabel, pnlColorClass, signedPrefix } from '../utils/pnlFormat.mjs'
import { deriveEntryBlock } from '../utils/deriveEntryBlock.mjs'
import { resolveRemediationTarget } from '../utils/resolveRemediationTarget.mjs'
import { START_LABELS } from '../utils/startState.mjs'
import { formatOperatorErrorText } from '../utils/formatOperatorError.mjs'
import {
  BULK_ACTIONS,
  countEligibleBulkActions,
  freezeBulkTarget,
  getFundSelectionDisabledReason,
  isFundSelectable,
  partitionBulkTargets,
  revalidateBulkTargets,
} from '../utils/fleetBulk.mjs'
import {
  DEFAULT_FLEET_PREFS,
  countTriageBuckets,
  getActiveExchanges,
  getDefaultSortDir,
  loadFleetPreferences,
  matchesSearchQuery,
  matchesTriageFilter,
  saveFleetPreferences,
  sortFleetCards,
} from '../utils/fleetTriage.mjs'
import { useLivePrice } from './celestial/livePrice'
import CelestialLoadingShell from './celestial/CelestialLoadingShell'
import MotionPauseButton from './celestial/MotionPauseButton'

// Summary-bar figures for the funds of one quote label (USD-pegged quotes share
// one). Money is never summed across labels: there is no FX conversion.
function summarizeQuoteGroup(quoteLabel, cards) {
  const totals = cards.reduce((acc, c) => ({
    deployed: acc.deployed + c.totalCostBasis,
    available: acc.available + c.availableCapital,
    unrealized: acc.unrealized + c.unrealizedPnL,
    realized: acc.realized + c.realizedPnL,
    totalReturn: acc.totalReturn + c.totalReturn,
    priceUnknown: acc.priceUnknown || c.priceUnknown,
    unrealizedPriceUnknown: acc.unrealizedPriceUnknown || c.unrealizedPriceUnknown,
    reservesPriceUnknown: acc.reservesPriceUnknown || c.reservesPriceUnknown,
    expectedCycleGain: acc.expectedCycleGain + c.expectedCycleGain,
  }), { deployed: 0, available: 0, unrealized: 0, realized: 0, totalReturn: 0, priceUnknown: false, unrealizedPriceUnknown: false, reservesPriceUnknown: false, expectedCycleGain: 0 })

  // Keep quote profits grouped by currency alongside the per-asset breakdown.
  const quoteBreakdown = cards.reduce((acc, card) => {
    const quote = card.quoteCurrency
    if (!acc[quote]) acc[quote] = { realized: 0, annual: 0 }
    acc[quote].realized += card.realizedUsdcPnL
    acc[quote].annual += card.estimatedDailyUsdc * 365
    return acc
  }, {})
  const assetBreakdown = cards.reduce((acc, c) => {
    if (c.realizedAssetPnL !== 0) {
      const asset = acc[c.baseCurrency] ??= { qty: 0, usd: 0, priceUnknown: false }
      asset.qty += c.realizedAssetPnL
      asset.usd += c.reservesValue
      asset.priceUnknown ||= c.reservesPriceUnknown
    }
    return acc
  }, {})

  const projectedCards = cards.filter(c => c.projectionReady && !c.priceUnknown && c.returnBasis > 0)
  const projectedCapital = projectedCards.reduce((sum, c) => sum + c.returnBasis, 0)
  const weightedApy = projectedCapital > 0
    ? projectedCards.reduce((sum, c) => sum + c.estimatedApy * c.returnBasis, 0) / projectedCapital
    : null

  // Aggregate annual yield projections
  const totalAnnualUsdc = cards.reduce((sum, c) => sum + (c.estimatedDailyUsdc * 365), 0)
  const annualAssetBreakdown = cards.reduce((acc, c) => {
    if (c.estimatedDailyAsset !== 0) {
      const key = c.baseCurrency
      const asset = acc[key] ??= { qty: 0, usd: 0, priceUnknown: false }
      asset.qty += c.estimatedDailyAsset * 365
      asset.usd += c.estimatedDailyAsset * 365 * c.lastPrice
      asset.priceUnknown ||= c.reservesPriceUnknown
    }
    return acc
  }, {})
  const annualAssets = Object.values(annualAssetBreakdown)

  return {
    quoteLabel,
    formatMoney: quoteFormatters(quoteLabel).formatMoney,
    totals,
    quoteBreakdown,
    assetBreakdown,
    projectedCards,
    weightedApy,
    annualAssetBreakdown,
    annualPriceUnknown: annualAssets.some(a => a.priceUnknown),
    totalAnnualLiquid: totalAnnualUsdc + annualAssets.reduce((sum, a) => sum + a.usd, 0),
  }
}

// Separates and names the currencies inside a summary tile. `truncates` marks a
// tile whose amounts can lose their trailing unit, so a lone non-USD quote is
// named there too. A USD-only tile adds no markup.
const QuoteSection = ({ label, mixed, truncates, children }) => mixed || (truncates && label !== 'USD') ? (
  <div className="mt-2">
    <div className="text-2xs font-medium text-gray-400">{label}</div>
    {children}
  </div>
) : children

// The gateway lists each (exchange, pair) fund separately.
const fundKey = (ex) => `${ex.name}::${ex.pair || ex.productId || ex.name || 'default'}`
const STATUS_REFRESH_INTERVAL_MS = 1000
const TICK_BATCH_MS = 1000

// Three.js loads only when a fund card with celestial bodies renders.
const CelestialVisualization = lazyRetry(() => import('./celestial/CelestialVisualization'))

// Each keyed observer can settle independently while Overview derives totals
// and closed/active grouping from the current list of funds.
const ObserveFundStatus = memo(function ObserveFundStatus({ fund, report, forget }) {
  const key = fundKey(fund)
  const { status, loading, error, stale, priceStale, startup, reload, socketStatus } = useFundStatus(fund.name, fund.pair || fund.productId)
  const lastSocketStatus = useRef(null)
  useLayoutEffect(() => () => forget(key), [forget, key])
  useLayoutEffect(() => {
    const fromSocket = socketStatus !== lastSocketStatus.current
    lastSocketStatus.current = socketStatus
    report(key, { status, loading, error, stale, priceStale, startup, reload }, fromSocket)
  }, [report, key, status, loading, error, stale, priceStale, startup, reload, socketStatus])
  return null
})

function buildFundCard(ex, snapshot, key) {
  const status = snapshot?.status
  const hasSnapshot = Boolean(status)
  const isStale = Boolean(snapshot?.stale)
  // Price taken from the last fill: the fund is still counted in totals.
  const priceStale = !isStale && Boolean(snapshot?.priceStale)
  const probeFailed = Boolean(snapshot?.error && hasSnapshot)
  const statusUnavailable = Boolean(snapshot?.error && !hasSnapshot)
  const statusPending = !snapshot || snapshot.loading
  const pair = ex.pair || ex.productId || 'BTC-USDC'
  const baseCurrency = getBaseCurrency(ex.productId || pair)
  const quoteCurrency = getQuoteCurrency(ex.productId || pair)
  const position = status?.position
  const market = status?.market
  const apy = status?.apy
  const regime = status?.regime
  const health = status?.health
  const celestial = status?.celestial
  const isRunning = !probeFailed && status?.isRunning === true
  const isDryRun = status?.isDryRun ?? false
  const engineDown = probeFailed || Boolean(status?.engineDown)
  const lifecycle = status?.lifecycle?.lifecycle || ex.lifecycle || 'active'

  const lastPrice = market?.lastPrice ?? 0

  // Position asset qty (syncPositionState already sums body assets into totalAsset)
  const totalAssetQty = position?.totalAsset ?? 0
  const totalAssetCostBasis = position?.totalCostBasis ?? 0
  // Total capital deployed including pending orders (for Capital widget)
  const totalCostBasis = apy?.deployedInPosition ?? totalAssetCostBasis
  // The server values the held position once (engine tick or stopped-fund status)
  const unrealizedPnL = position?.unrealizedPnL ?? 0
  const unrealizedPriceUnknown = totalAssetQty > 0 && (Boolean(apy?.priceUnknown) || !(lastPrice > 0))
  const unrealizedPct = totalAssetCostBasis > 0 ? (unrealizedPnL / totalAssetCostBasis) * 100 : 0

  const realizedUsdcPnL = apy?.realizedReturn ?? 0
  const realizedAssetPnL = position?.realizedAssetPnL ?? 0
  const reservesValue = apy?.reservesValue ?? 0
  const realizedPnL = realizedUsdcPnL + reservesValue
  const totalReturn = apy?.totalReturn ?? 0
  const priceUnknown = Boolean(apy?.priceUnknown)
  const reservesPriceUnknown = priceUnknown && realizedAssetPnL !== 0
  const availableCapital = apy?.availableCapital ?? 0
  // eslint-disable-next-line no-restricted-syntax -- the fund cap falling back to the apy total, not a regime default
  const maxUsdcDeployed = status?.config?.maxUsdcDeployed ?? apy?.maxUsdcDeployed ?? 0
  const overMax = maxUsdcDeployed > 0 ? Math.max(0, totalCostBasis - maxUsdcDeployed) : 0
  const estimatedApy = apy?.estimatedApy ?? 0
  const capitalBasis = apy?.capitalBasis ?? 0
  // Time-weighted principal when deposits/withdrawals were recorded (matches the server APY denominator)
  const returnBasis = apy?.averageCapital || capitalBasis
  const elapsedDays = apy?.elapsedDays ?? 0
  const cyclesPerDay = apy?.cyclesPerDay ?? 0
  const projectionReady = apy != null && (apy.projectionReady ?? elapsedDays >= 1)
  const estimatedDailyUsdc = apy?.estimatedDailyUsdc ?? 0
  const estimatedDailyAsset = apy?.estimatedDailyAsset ?? 0
  const totalLiquidValuePercent = !reservesPriceUnknown && returnBasis > 0 ? 100 * realizedPnL / returnBasis : null
  const engineStartTime = apy?.engineStartTime
  const cycleBuys = position?.cycleBuys ?? 0
  const maxCycleBuys = fieldValue(status?.config, 'maxCycleBuys')
  const cyclesCompleted = position?.cyclesCompleted ?? 0
  const bodiesActive = celestial?.bodiesActive ?? 0
  const tierSummary = celestial?.tierSummary || ''
  const regimeMode = regime?.mode || (status?.config?.regimeMode) || null
  const healthMode = probeFailed ? 'ENGINE_DOWN' : health?.mode || 'STOPPED'

  const expectedCycleGain = celestial?.expectedGainAtTarget ?? 0

  return {
    exchange: ex.name,
    pair,
    key,
    hasSnapshot,
    statusUnavailable,
    statusPending,
    stale: isStale,
    priceStale,
    probeFailed,
    startup: snapshot?.startup ?? null,
    baseCurrency,
    quoteCurrency,
    isRunning,
    isDryRun,
    engineDown,
    lifecycle,
    healthMode,
    regimeMode,
    entryBlock: isStale ? null : deriveEntryBlock(status),
    hasLedgerGap: !isStale && status?.positionCoverage?.hasLedgerGap === true,
    lastPrice,
    totalAssetQty,
    totalCostBasis,
    availableCapital,
    overMax,
    unrealizedPnL,
    unrealizedPriceUnknown,
    unrealizedPct,
    expectedCycleGain,
    realizedPnL,
    realizedUsdcPnL,
    totalReturn,
    reservesValue,
    priceUnknown,
    reservesPriceUnknown,
    estimatedApy,
    capitalBasis,
    returnBasis,
    elapsedDays,
    cyclesPerDay,
    projectionReady,
    isApyClamped: Boolean(apy?.isApyClamped),
    apyBasis: apy?.apyBasis,
    estimatedDailyUsdc,
    estimatedDailyAsset,
    totalLiquidValuePercent,
    realizedAssetPnL,
    engineStartTime,
    cycleBuys,
    maxCycleBuys,
    cyclesCompleted,
    bodiesActive,
    tierSummary,
    celestial,
    pendingOrders: status?.pendingOrders,
    totalAssetCostBasis,
    maxUsdcDeployed,
  }
}

function areCardsEqual(prevCard, nextCard) {
  if (prevCard === nextCard) return true
  if (!prevCard || !nextCard) return false
  const keys = Object.keys(nextCard)
  if (keys.length !== Object.keys(prevCard).length) return false
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]
    if (!Object.is(prevCard[key], nextCard[key])) return false
  }
  return true
}

function SummaryBarSkeleton() {
  return (
    <div aria-hidden="true" className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-6">
      {Array.from({ length: 4 }, (_, index) => (
        <div key={index} className="bg-gray-800 border border-gray-700 rounded-lg p-3 sm:p-4 min-h-24 space-y-2.5">
          <div className="h-3 w-20 rounded-sm bg-gray-700/80 motion-safe:animate-pulse" />
          <div className="h-5 w-28 rounded-sm bg-gray-700/70 motion-safe:animate-pulse" />
          <div className="h-3 w-16 rounded-sm bg-gray-700/60 motion-safe:animate-pulse" />
        </div>
      ))}
    </div>
  )
}

function FundCardSkeletonBody({ className = '' }) {
  return (
    <div aria-hidden="true" className={`space-y-4 flex-1 flex flex-col justify-between ${className}`}>
      <div className="flex gap-2">
        <div className="h-5 w-16 rounded-sm bg-gray-700/70 motion-safe:animate-pulse" />
        <div className="h-5 w-20 rounded-sm bg-gray-700/60 motion-safe:animate-pulse" />
      </div>
      <div className="space-y-1.5">
        <div className="h-3 w-12 rounded-sm bg-gray-700/60 motion-safe:animate-pulse" />
        <div className="h-6 w-28 rounded-sm bg-gray-700/80 motion-safe:animate-pulse" />
      </div>
      <div className="grid grid-cols-2 gap-3">
        {Array.from({ length: 4 }, (_, cell) => (
          <div key={cell} className="space-y-1.5">
            <div className="h-3 w-20 rounded-sm bg-gray-700/60 motion-safe:animate-pulse" />
            <div className="h-4 w-24 rounded-sm bg-gray-700/80 motion-safe:animate-pulse" />
          </div>
        ))}
      </div>
      <div className="border-t border-gray-700 pt-2 flex items-center justify-between">
        <div className="h-3 w-16 rounded-sm bg-gray-700/60 motion-safe:animate-pulse" />
        <div className="h-3 w-20 rounded-sm bg-gray-700/60 motion-safe:animate-pulse" />
      </div>
    </div>
  )
}

function Overview({ funds: exchanges, fundsLoaded, fundsError, refreshFunds, onAddFund }) {
  const { addToast } = useToast()
  const router = useContext(RouterContext)
  const routerSearch = router?.location?.search ?? (typeof window !== 'undefined' ? window.location.search : '')
  const [snapshotMap, setSnapshotMap] = useState({})
  const [fleetPrefs, setFleetPrefs] = useState(() => loadFleetPreferences(routerSearch))
  const prevSearchRef = useRef(routerSearch)
  useEffect(() => {
    if (prevSearchRef.current === routerSearch) return
    prevSearchRef.current = routerSearch
    if (!routerSearch) return
    const exchange = new URLSearchParams(routerSearch).get('exchange')?.trim().toLowerCase()
    if (!exchange) return
    setFleetPrefs((prev) => (prev.exchangeFilter === exchange ? prev : { ...prev, exchangeFilter: exchange }))
  }, [routerSearch])
  const [searchQuery, setSearchQuery] = useState('')
  const searchInputRef = useRef(null)
  const filtersToggleRef = useRef(null)
  const [pendingActions, setPendingActions] = useState({})
  const pendingActionsRef = useRef(new Set())
  const [selectedKeys, setSelectedKeys] = useState(() => new Set())
  const [bulkConfirmSnapshot, setBulkConfirmSnapshot] = useState(null)
  const [bulkPending, setBulkPending] = useState(false)
  const [bulkBanner, setBulkBanner] = useState(null)
  const { viewMode, triageFilter, exchangeFilter, sortField, sortDir } = fleetPrefs
  const updateFleetPrefs = useCallback((updater) => {
    setFleetPrefs((prev) => {
      const next = typeof updater === 'function' ? updater(prev) : { ...prev, ...updater }
      saveFleetPreferences(next)
      return next
    })
  }, [])
  const handleTriageFilterChange = useCallback((nextFilter) => {
    updateFleetPrefs({ triageFilter: nextFilter })
  }, [updateFleetPrefs])
  const handleExchangeFilterChange = useCallback((nextExchange) => {
    updateFleetPrefs({ exchangeFilter: nextExchange })
  }, [updateFleetPrefs])
  const handleSortFieldChange = useCallback((nextField) => {
    updateFleetPrefs((prev) => ({
      ...prev,
      sortField: nextField,
      sortDir: getDefaultSortDir(nextField),
    }))
  }, [updateFleetPrefs])
  const handleToggleSortDir = useCallback(() => {
    updateFleetPrefs((prev) => ({
      ...prev,
      sortDir: prev.sortDir === 'asc' ? 'desc' : 'asc',
    }))
  }, [updateFleetPrefs])
  const handleColumnSort = useCallback((columnId) => {
    updateFleetPrefs((prev) => (
      prev.sortField === columnId
        ? { ...prev, sortDir: prev.sortDir === 'asc' ? 'desc' : 'asc' }
        : { ...prev, sortField: columnId, sortDir: getDefaultSortDir(columnId) }
    ))
  }, [updateFleetPrefs])
  const handleViewModeChange = useCallback((nextViewMode) => {
    updateFleetPrefs({ viewMode: nextViewMode })
  }, [updateFleetPrefs])
  const handleSearchQueryChange = useCallback((nextQuery) => {
    setSearchQuery(nextQuery)
  }, [])
  const handleResetFilters = useCallback(() => {
    setSearchQuery('')
    updateFleetPrefs((prev) => ({
      ...DEFAULT_FLEET_PREFS,
      viewMode: prev.viewMode,
    }))
    // The empty state holding the button goes away, so move focus to a field that stays.
    if (searchInputRef.current) {
      searchInputRef.current.focus()
    } else {
      filtersToggleRef.current?.focus()
    }
  }, [updateFleetPrefs])
  const lastStatusRefresh = useRef(-Infinity)
  const pending = useRef({})
  const tickTimer = useRef(null)
  // Stable so a push for one fund does not re-render every memoized card.
  const snapshotMapRef = useRef(snapshotMap)
  useLayoutEffect(() => { snapshotMapRef.current = snapshotMap }, [snapshotMap])
  useLayoutEffect(() => () => {
    clearTimeout(tickTimer.current)
    tickTimer.current = null
    pending.current = {}
  }, [])

  const report = useCallback((key, snapshot, fromSocket) => {
    if (lastStatusRefresh.current === -Infinity) lastStatusRefresh.current = Date.now()
    const previous = snapshotMapRef.current[key]
    // Health, lifecycle and probe changes should be visible immediately.
    const tickOnly = fromSocket && previous?.status && !previous.loading && !snapshot.loading &&
      previous.error === snapshot.error && previous.stale === snapshot.stale &&
      previous.startup?.state === snapshot.startup?.state &&
      previous.status.isRunning === snapshot.status.isRunning &&
      previous.status.isDryRun === snapshot.status.isDryRun &&
      previous.status.engineDown === snapshot.status.engineDown &&
      previous.status.health?.mode === snapshot.status.health?.mode &&
      previous.status.lifecycle?.lifecycle === snapshot.status.lifecycle?.lifecycle
    if (!tickOnly) {
      delete pending.current[key]
      setSnapshotMap(current => ({ ...current, [key]: snapshot }))
      return
    }
    pending.current[key] = snapshot
    if (tickTimer.current !== null) return
    tickTimer.current = setTimeout(() => {
      const batch = pending.current
      pending.current = {}
      tickTimer.current = null
      if (Object.keys(batch).length) setSnapshotMap(current => ({ ...current, ...batch }))
    }, TICK_BATCH_MS)
  }, [])
  const forget = useCallback(key => {
    delete pending.current[key]
    setSnapshotMap(previous => {
      const next = { ...previous }
      delete next[key]
      return next
    })
  }, [])

  const retryFund = useCallback(key => snapshotMapRef.current[key]?.reload(), [])
  const handleEngineAction = useCallback(async (key, exchange, pair, action) => {
    if (pendingActionsRef.current.has(key)) return
    pendingActionsRef.current.add(key)
    setPendingActions((prev) => ({ ...prev, [key]: action }))

    const endpointMap = {
      start: { path: 'start', failureTitle: 'Failed to start regime engine' },
      stop: { path: 'stop', failureTitle: 'Failed to stop regime engine' },
      reactivate: { path: 'reopen', body: { expectedLifecycle: 'draining' }, failureTitle: 'Failed to reactivate fund' },
    }
    const spec = endpointMap[action]
    if (!spec) {
      pendingActionsRef.current.delete(key)
      setPendingActions((prev) => {
        const next = { ...prev }
        delete next[key]
        return next
      })
      return
    }

    // Send the mode this card shows so the engine can refuse (409) a stale one.
    // The card coerces an unknown mode to false, so read the snapshot.
    const isDryRun = snapshotMapRef.current[key]?.status?.isDryRun
    const body = { ...spec.body, ...(typeof isDryRun === 'boolean' ? { expectedDryRun: isDryRun } : {}) }

    try {
      const result = await apiPost(`/api/${exchange}/regime/${spec.path}${buildPairQuery(pair)}`, body, { allowEmpty: true })
      if (!result.ok) {
        if (result.status === 409) {
          snapshotMapRef.current[key]?.reload({ replace: true })
          refreshFunds?.()
        }
        addToast({
          type: 'error',
          title: `${spec.failureTitle} (${exchange}/${pair})`,
          message: describeMutationFailure(result),
        })
        return
      }

      if (action === 'start') {
        if (result.data?.autoClosed) {
          updateFundStatus(exchange, pair, { regimeRunning: false, lifecycle: 'closed', engineDown: false })
          addToast({
            type: 'info',
            title: 'Fund closed automatically',
            message: `${exchange}/${pair} had already drained when the engine started.`,
          })
        } else {
          const nextStatus = result.data?.status
          updateFundStatus(exchange, pair, {
            regimeRunning: true,
            ...(nextStatus?.isDryRun !== undefined ? { dryRun: nextStatus.isDryRun } : {}),
            ...(nextStatus?.lifecycle?.lifecycle ? { lifecycle: nextStatus.lifecycle.lifecycle } : {}),
            engineDown: false,
          })
          snapshotMapRef.current[key]?.reload()
        }
      } else if (action === 'stop') {
        updateFundStatus(exchange, pair, { regimeRunning: false, startup: null })
        snapshotMapRef.current[key]?.reload()
      } else if (action === 'reactivate') {
        const wasRunning = snapshotMapRef.current[key]?.status?.isRunning === true
        updateFundStatus(exchange, pair, { lifecycle: 'active' })
        snapshotMapRef.current[key]?.reload()
        refreshFunds?.()
        addToast({
          type: 'success',
          title: `Reactivated ${exchange}/${pair}`,
          message: wasRunning
            ? 'New entries are allowed again. Open take-profit orders stay in place.'
            : 'Fund is active again. Click Start to resume trading.',
        })
      }
    } finally {
      pendingActionsRef.current.delete(key)
      setPendingActions((prev) => {
        if (!(key in prev)) return prev
        const next = { ...prev }
        delete next[key]
        return next
      })
    }
  }, [addToast, refreshFunds])
  const reloadStatuses = useCallback((list, options) => {
    lastStatusRefresh.current = Date.now()
    for (const ex of list) snapshotMapRef.current[fundKey(ex)]?.reload(options)
  }, [])
  const load = useCallback(async () => {
    const refreshed = await refreshFunds()
    if (refreshed) reloadStatuses(refreshed, { replace: true })
  }, [refreshFunds, reloadStatuses])

  const reconcileStatuses = useEffectEvent(() => {
    if (fundsLoaded && exchanges.length) reloadStatuses(exchanges)
  })
  const handleState = useEffectEvent(state => {
    if (typeof state?.exchange !== 'string' || typeof state.isRunning !== 'boolean') return false
    const fund = exchanges.find(ex => ex.name === state.exchange && (ex.pair || ex.productId) === state.pair)
    if (!fund) return false
    const pair = fund.pair || fund.productId
    if (state.engineDown) {
      updateFundStatus(fund.name, pair, { engineDown: true })
    } else if (!state.isRunning && ['closed', 'active'].includes(state.lifecycle)) {
      // Defer close/reopen reconciliation while hidden until the tab is visible again.
      if (document.visibilityState === 'hidden') return true
      // Reconcile the full financial status for a close or reopen.
      snapshotMap[fundKey(fund)]?.reload({ replace: true })
    }
    return false
  })

  useEffect(() => {
    const socket = getRealtimeClient()
    let visibilityTimer = null
    let needsReconcile = false
    const receiveState = (state) => {
      if (handleState(state)) needsReconcile = true
    }
    const refresh = () => {
      clearTimeout(visibilityTimer)
      visibilityTimer = null
      if (document.visibilityState === 'hidden') {
        needsReconcile = true
        return
      }
      needsReconcile = false
      reconcileStatuses()
    }
    const handleDisconnect = () => {
      needsReconcile = true
    }
    const handleReconnect = () => {
      if (document.visibilityState === 'hidden') {
        clearTimeout(visibilityTimer)
        visibilityTimer = null
        needsReconcile = true
        return
      }
      refresh()
    }
    const handleVisibility = () => {
      clearTimeout(visibilityTimer)
      visibilityTimer = null
      if (document.visibilityState !== 'visible') return
      if (!needsReconcile && socket.connected) return
      const wait = lastStatusRefresh.current + STATUS_REFRESH_INTERVAL_MS - Date.now()
      if (wait > 0) visibilityTimer = setTimeout(refresh, wait)
      else refresh()
    }

    socket.on('regime:state', receiveState)
    socket.on('disconnect', handleDisconnect)
    // The gateway reaching an engine again is a reconnect for that engine's funds.
    socket.on('engine:up', handleReconnect)
    const stopReconnect = subscribeToReconnect(socket, handleReconnect)
    document.addEventListener('visibilitychange', handleVisibility)
    return () => {
      socket.off('regime:state', receiveState)
      socket.off('disconnect', handleDisconnect)
      socket.off('engine:up', handleReconnect)
      stopReconnect()
      document.removeEventListener('visibilitychange', handleVisibility)
      clearTimeout(visibilityTimer)
    }
  }, [])

  // Build card data from exchanges + statuses, caching per-fund projections by (fund, snapshot).
  const cardCacheRef = useRef(new Map())
  const cards = useMemo(() => {
    const prevCache = cardCacheRef.current
    const nextCache = new Map()
    const nextCards = exchanges.map((ex) => {
      const key = fundKey(ex)
      const snapshot = snapshotMap[key]
      const cached = prevCache.get(key)
      if (cached && cached.fund === ex && cached.snapshot === snapshot) {
        nextCache.set(key, cached)
        return cached.card
      }
      const nextCard = buildFundCard(ex, snapshot, key)
      const card = cached && areCardsEqual(cached.card, nextCard) ? cached.card : nextCard
      nextCache.set(key, { fund: ex, snapshot, card })
      return card
    })
    cardCacheRef.current = nextCache
    return nextCards
  }, [exchanges, snapshotMap])

  // Aggregate summary and derived fleet collections
  const {
    availableCards,
    unavailableCount,
    pendingCount,
    closedCards,
    activeCards,
  } = useMemo(() => {
    const available = []
    const closed = []
    const active = []
    let unavailable = 0
    let pending = 0
    for (const c of cards) {
      if (!c.statusPending && !c.statusUnavailable && !c.stale) available.push(c)
      if (c.statusUnavailable || c.stale) unavailable += 1
      if (c.statusPending) pending += 1
      if (c.lifecycle === 'closed' && !c.statusPending && !c.statusUnavailable) {
        closed.push(c)
      } else {
        active.push(c)
      }
    }
    return {
      availableCards: available,
      unavailableCount: unavailable,
      pendingCount: pending,
      closedCards: closed,
      activeCards: active,
    }
  }, [cards])

  const activeExchangesRef = useRef([])
  const activeExchanges = useMemo(() => {
    const next = getActiveExchanges(cards)
    const prev = activeExchangesRef.current
    if (prev.length === next.length && prev.every((ex, i) => ex === next[i])) {
      return prev
    }
    activeExchangesRef.current = next
    return next
  }, [cards])

  const scopedCards = useMemo(() => {
    const trimmedSearch = searchQuery.trim()
    if (exchangeFilter === 'all' && !trimmedSearch) return activeCards
    return activeCards.filter((c) => (
      (exchangeFilter === 'all' || c.exchange === exchangeFilter)
      && (!trimmedSearch || matchesSearchQuery(c, trimmedSearch))
    ))
  }, [activeCards, exchangeFilter, searchQuery])

  const visibleClosedCards = useMemo(() => {
    const trimmedSearch = searchQuery.trim()
    if (exchangeFilter === 'all' && !trimmedSearch) return closedCards
    return closedCards.filter((c) => (
      (exchangeFilter === 'all' || c.exchange === exchangeFilter)
      && (!trimmedSearch || matchesSearchQuery(c, trimmedSearch))
    ))
  }, [closedCards, exchangeFilter, searchQuery])

  const closedFundsHeading = useMemo(() => {
    const trimmedSearch = searchQuery.trim()
    const filters = []
    if (exchangeFilter !== 'all') filters.push(formatExchangeName(exchangeFilter))
    if (trimmedSearch) filters.push(`"${trimmedSearch}"`)
    if (filters.length === 0) return 'Closed Funds'
    return `Closed Funds (${visibleClosedCards.length} matching ${filters.join(', ')})`
  }, [exchangeFilter, searchQuery, visibleClosedCards.length])

  const triageCountsRef = useRef(null)
  const triageCounts = useMemo(() => {
    const next = countTriageBuckets(scopedCards)
    const prev = triageCountsRef.current
    if (
      prev &&
      prev.all === next.all &&
      prev.attention === next.attention &&
      prev.degraded === next.degraded &&
      prev.blocked === next.blocked &&
      prev.ledgerGap === next.ledgerGap
    ) {
      return prev
    }
    triageCountsRef.current = next
    return next
  }, [scopedCards])

  const visibleActiveCardsRef = useRef([])
  const visibleActiveCards = useMemo(() => {
    const next = sortFleetCards(
      triageFilter === 'all'
        ? scopedCards
        : scopedCards.filter(c => matchesTriageFilter(c, triageFilter)),
      sortField,
      sortDir,
    )
    const prev = visibleActiveCardsRef.current
    if (prev.length === next.length && prev.every((card, i) => card === next[i])) {
      return prev
    }
    visibleActiveCardsRef.current = next
    return next
  }, [scopedCards, triageFilter, sortField, sortDir])
  const fundsFiltered = triageFilter !== 'all' || exchangeFilter !== 'all' || Boolean(searchQuery.trim())
  const activeFundsStatus = !fundsFiltered || activeCards.length === 0 ? ''
    : visibleActiveCards.length === 0 ? 'No active funds match the filters'
      : `${visibleActiveCards.length} of ${activeCards.length} active funds shown`

  const selectableVisibleCards = useMemo(
    () => visibleActiveCards.filter((card) => isFundSelectable(card)),
    [visibleActiveCards],
  )
  const selectableVisibleKeySetRef = useRef(new Set())
  const selectableVisibleKeySet = useMemo(() => {
    const next = new Set(selectableVisibleCards.map((card) => card.key))
    const prev = selectableVisibleKeySetRef.current
    if (prev.size === next.size) {
      let same = true
      for (const key of next) {
        if (!prev.has(key)) {
          same = false
          break
        }
      }
      if (same) return prev
    }
    selectableVisibleKeySetRef.current = next
    return next
  }, [selectableVisibleCards])

  // Clear selections for funds that disappear from the visible filter scope
  // or become pending, unavailable, engineDown, or closed.
  useEffect(() => {
    setSelectedKeys((prev) => {
      if (prev.size === 0) return prev
      let changed = false
      const next = new Set()
      for (const key of prev) {
        if (selectableVisibleKeySet.has(key)) next.add(key)
        else changed = true
      }
      return changed ? next : prev
    })
  }, [selectableVisibleKeySet])

  const selectedCards = useMemo(
    () => selectableVisibleCards.filter((card) => selectedKeys.has(card.key)),
    [selectableVisibleCards, selectedKeys],
  )
  const eligibleBulkCountsRef = useRef(null)
  const eligibleBulkCounts = useMemo(() => {
    const next = countEligibleBulkActions(selectedCards)
    const prev = eligibleBulkCountsRef.current
    if (
      prev &&
      prev.stop === next.stop &&
      prev.start === next.start &&
      prev.reactivate === next.reactivate
    ) {
      return prev
    }
    eligibleBulkCountsRef.current = next
    return next
  }, [selectedCards])
  const allVisibleSelected = selectableVisibleCards.length > 0 && selectedCards.length === selectableVisibleCards.length

  const selectionStateRef = useRef({ selectableVisibleCards, selectedCards })
  useLayoutEffect(() => {
    selectionStateRef.current = { selectableVisibleCards, selectedCards }
  }, [selectableVisibleCards, selectedCards])

  const handleToggleSelect = useCallback((key, checked) => {
    if (bulkPending || pendingActionsRef.current.has(key)) return
    setSelectedKeys((prev) => {
      const next = new Set(prev)
      if (checked) next.add(key)
      else next.delete(key)
      return next
    })
  }, [bulkPending])

  const handleToggleSelectAll = useCallback((checked) => {
    if (bulkPending) return
    if (!checked) {
      setSelectedKeys(new Set())
      return
    }
    setSelectedKeys(new Set(
      selectionStateRef.current.selectableVisibleCards
        .filter((card) => !pendingActionsRef.current.has(card.key))
        .map((card) => card.key),
    ))
  }, [bulkPending])

  const handleSelectAllVisible = useCallback(() => {
    handleToggleSelectAll(true)
  }, [handleToggleSelectAll])

  const handleClearSelection = useCallback(() => {
    if (bulkPending) return
    setSelectedKeys(new Set())
  }, [bulkPending])

  const cardByKey = useMemo(
    () => new Map(cards.map((card) => [card.key, card])),
    [cards],
  )
  const visibleActiveKeySet = useMemo(
    () => new Set(visibleActiveCards.map((card) => card.key)),
    [visibleActiveCards],
  )
  const latestFleetStateRef = useRef({ cardByKey, visibleActiveKeySet })
  useLayoutEffect(() => {
    latestFleetStateRef.current = { cardByKey, visibleActiveKeySet }
  }, [cardByKey, visibleActiveKeySet])

  const handleBulkActionRequest = useCallback((actionId) => {
    if (bulkPending || !BULK_ACTIONS[actionId]) return
    const { eligible, skipped } = partitionBulkTargets(selectionStateRef.current.selectedCards, actionId)
    if (eligible.length === 0) return
    setBulkConfirmSnapshot({
      actionId,
      confirmedTargets: eligible.map(freezeBulkTarget),
      skipped: skipped.map(({ card, reason }) => ({
        ...freezeBulkTarget(card),
        reason,
      })),
    })
  }, [bulkPending])

  const bulkConfirmPlan = useMemo(() => {
    if (!bulkConfirmSnapshot) return null
    const spec = BULK_ACTIONS[bulkConfirmSnapshot.actionId]
    if (!spec) return null
    const { ready, invalidated } = revalidateBulkTargets(
      bulkConfirmSnapshot.confirmedTargets,
      cardByKey,
      visibleActiveKeySet,
      bulkConfirmSnapshot.actionId,
      pendingActions,
    )
    let liveCount = 0
    let dryRunCount = 0
    for (const target of ready) {
      if (target.isDryRun) dryRunCount += 1
      else liveCount += 1
    }
    return {
      spec,
      ready,
      invalidated,
      skipped: bulkConfirmSnapshot.skipped,
      liveCount,
      dryRunCount,
    }
  }, [bulkConfirmSnapshot, cardByKey, visibleActiveKeySet, pendingActions])

  const handleBulkConfirm = useCallback(async () => {
    if (!bulkConfirmSnapshot || bulkPending) return
    const spec = BULK_ACTIONS[bulkConfirmSnapshot.actionId]
    if (!spec) {
      setBulkConfirmSnapshot(null)
      return
    }
    // Revalidate the frozen confirmed keys against the latest fleet state right
    // before submitting so no newly-eligible fund can sneak in and no stale,
    // closed, or mode-changed fund is mutated.
    const { cardByKey: latestCardByKey, visibleActiveKeySet: latestVisibleKeySet } = latestFleetStateRef.current
    const { ready: targets, invalidated } = revalidateBulkTargets(
      bulkConfirmSnapshot.confirmedTargets,
      latestCardByKey,
      latestVisibleKeySet,
      bulkConfirmSnapshot.actionId,
      pendingActionsRef.current,
    )
    setBulkConfirmSnapshot(null)
    if (targets.length === 0) {
      if (invalidated.length > 0) {
        addToast({
          type: 'info',
          title: `No confirmed funds remained eligible to ${spec.label.toLowerCase()}`,
          message: invalidated.map(({ target, reason }) => `${formatExchangeName(target.exchange)}/${target.pair} (${reason})`).join('; '),
        })
      }
      return
    }

    setBulkBanner(null)
    setBulkPending(true)
    const targetKeys = targets.map((target) => target.key)
    for (const key of targetKeys) pendingActionsRef.current.add(key)
    setPendingActions((prev) => {
      const next = { ...prev }
      for (const key of targetKeys) next[key] = spec.id
      return next
    })

    try {
      const result = await apiPost('/api/regime/bulk', {
        action: spec.apiAction,
        ...(spec.expectedLifecycle ? { expectedLifecycle: spec.expectedLifecycle } : {}),
        targets: targets.map((target) => ({
          exchange: target.exchange,
          pair: target.pair,
          expectedDryRun: Boolean(target.isDryRun),
        })),
      })

      const outcomes = Array.isArray(result.data?.results) ? result.data.results : null
      if (!outcomes) {
        const message = describeMutationFailure(result)
        setBulkBanner({
          tone: 'error',
          title: `Bulk ${spec.label.toLowerCase()} failed`,
          message,
          failures: [],
        })
        addToast({
          type: 'error',
          title: `Bulk ${spec.label.toLowerCase()} failed`,
          message,
        })
        return
      }

      const targetByKey = new Map(targets.map((target) => [target.key, target]))
      const succeededKeys = new Set()
      const failures = []
      let needsFleetRefresh = false

      for (const outcome of outcomes) {
        const key = `${outcome.exchange}::${outcome.pair}`
        const target = targetByKey.get(key)
        if (!outcome.success) {
          failures.push({
            key,
            exchange: outcome.exchange,
            pair: outcome.pair,
            error: describeMutationFailure(
              { status: outcome.statusCode, error: outcome.error },
              'Request failed',
              { exchange: outcome.exchange },
            ),
          })
          // A 409 means the card's mode or lifecycle is stale: reload it and the fleet once below.
          if (outcome.statusCode === 409) needsFleetRefresh = true
          snapshotMapRef.current[key]?.reload()
          continue
        }
        succeededKeys.add(key)
        if (spec.id === 'start') {
          if (outcome.autoClosed) {
            updateFundStatus(outcome.exchange, outcome.pair, { regimeRunning: false, lifecycle: 'closed', engineDown: false })
          } else {
            const nextStatus = outcome.status
            updateFundStatus(outcome.exchange, outcome.pair, {
              regimeRunning: true,
              ...(nextStatus?.isDryRun !== undefined ? { dryRun: nextStatus.isDryRun } : {}),
              ...(nextStatus?.lifecycle?.lifecycle ? { lifecycle: nextStatus.lifecycle.lifecycle } : {}),
              engineDown: false,
            })
            snapshotMapRef.current[key]?.reload()
          }
        } else if (spec.id === 'stop') {
          updateFundStatus(outcome.exchange, outcome.pair, { regimeRunning: false, startup: null })
          snapshotMapRef.current[key]?.reload()
        } else if (spec.id === 'reactivate') {
          needsFleetRefresh = true
          updateFundStatus(outcome.exchange, outcome.pair, { lifecycle: 'active' })
          if (target) snapshotMapRef.current[target.key]?.reload()
        }
      }

      if (needsFleetRefresh) refreshFunds?.()

      if (succeededKeys.size > 0) {
        setSelectedKeys((prev) => {
          const next = new Set(prev)
          for (const key of succeededKeys) next.delete(key)
          return next
        })
      }

      if (failures.length === 0) {
        addToast({
          type: 'success',
          title: `${spec.pastTense} ${plural(succeededKeys.size, 'fund')}`,
          message: targets.map((c) => `${formatExchangeName(c.exchange)}/${c.pair}`).join(', '),
        })
      } else {
        const title = succeededKeys.size > 0
          ? `${spec.pastTense} ${succeededKeys.size} of ${outcomes.length} funds (${failures.length} failed)`
          : `Failed to ${spec.label.toLowerCase()} ${plural(failures.length, 'fund')}`
        setBulkBanner({
          tone: succeededKeys.size > 0 ? 'warning' : 'error',
          title,
          message: null,
          failures,
        })
        addToast({
          type: 'error',
          title,
          message: failures.map((f) => `${formatExchangeName(f.exchange)}/${f.pair}: ${f.error}`).join('; '),
        })
      }
    } finally {
      setBulkPending(false)
      for (const key of targetKeys) pendingActionsRef.current.delete(key)
      setPendingActions((prev) => {
        const next = { ...prev }
        let changed = false
        for (const key of targetKeys) {
          if (key in next) {
            delete next[key]
            changed = true
          }
        }
        return changed ? next : prev
      })
    }
  }, [addToast, bulkConfirmSnapshot, bulkPending, refreshFunds])

  const quoteGroups = useMemo(() => {
    const cardsByQuote = new Map()
    for (const card of availableCards) {
      const { quoteLabel } = quoteFormatters(card.quoteCurrency)
      let group = cardsByQuote.get(quoteLabel)
      if (!group) {
        group = []
        cardsByQuote.set(quoteLabel, group)
      }
      group.push(card)
    }
    return [...cardsByQuote].map(([label, group]) => summarizeQuoteGroup(label, group))
  }, [availableCards])
  const mixed = quoteGroups.length > 1

  const tableResetKeys = useMemo(
    () => [viewMode, triageFilter, exchangeFilter, searchQuery, sortField, sortDir],
    [viewMode, triageFilter, exchangeFilter, searchQuery, sortField, sortDir],
  )

  if (!fundsLoaded && !fundsError) {
    return (
      <div>
        <PageHeader title="Funds" className="mb-4" />
        <span role="status" className="sr-only">Loading funds...</span>
        <SummaryBarSkeleton />
        <div aria-hidden="true" className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
          {Array.from({ length: 3 }, (_, index) => (
            <Card key={index} className="min-h-80 flex flex-col justify-between space-y-4">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  <div className="size-7 rounded-sm bg-gray-700/80 motion-safe:animate-pulse" />
                  <div className="h-4 w-32 rounded-sm bg-gray-700/80 motion-safe:animate-pulse" />
                </div>
                <div className="h-5 w-16 rounded-sm bg-gray-700/70 motion-safe:animate-pulse" />
              </div>
              <FundCardSkeletonBody />
            </Card>
          ))}
        </div>
      </div>
    )
  }

  const hasCelestialPreviews = viewMode === 'cards' && visibleActiveCards.some(
    card => !card.statusPending && !card.statusUnavailable && card.celestial?.bodies?.length > 0,
  )

  return (
    <div>
      {exchanges.map(fund => <ObserveFundStatus key={fundKey(fund)} fund={fund} report={report} forget={forget} />)}
      {/* Header with Add Fund button */}
      <PageHeader title="Funds" className="mb-4" actions={
        <>
          {hasCelestialPreviews && <MotionPauseButton />}
          <Button
            onClick={onAddFund}
            variant="primary" size="compact" className="font-medium"
            title="Create a new trading fund on a supported exchange"
          >
            + Add Fund
          </Button>
        </>
      } />
      <Link to="/keys" className="mb-4 mr-4 inline-flex min-h-10 items-center text-sm text-blue-300 hover:underline">
        Exchange Keys
      </Link>
      <Link to="/presets" className="mb-4 mr-4 inline-flex min-h-10 items-center text-sm text-blue-300 hover:underline">
        Global Aggressiveness Presets
      </Link>
      <Link to="/systems" className="mb-4 inline-flex min-h-10 items-center text-sm text-blue-300 hover:underline">
        Celestial visualization showcase
      </Link>

      {fundsError && (
        <RetryBanner message={`Unable to load exchanges: ${fundsError}`} onRetry={load} size="compact" />
      )}

      {/* Aggregate summary bar: skeleton while initial statuses load, hidden when zero funds are available */}
      {availableCards.length > 0 ? (
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-6">
          <Card padding="p-3 sm:p-4" className="min-w-0 overflow-hidden">
            <div className="text-xs text-gray-400 mb-1">Capital</div>
            {quoteGroups.map(({ quoteLabel, formatMoney, totals }) => (
              <QuoteSection key={quoteLabel} label={quoteLabel} mixed={mixed} truncates>
                <div className="text-base sm:text-lg font-bold text-white truncate">{formatMoney(totals.deployed)}</div>
                <div className="text-xs text-gray-400">deployed</div>
                <div className="text-sm text-cyan-400 truncate">{formatMoney(totals.available)}</div>
                <div className="text-xs text-gray-400">available</div>
              </QuoteSection>
            ))}
          </Card>
          <Card padding="p-3 sm:p-4" className="min-w-0 overflow-hidden">
            <div className="text-xs text-gray-400 mb-1">Unrealized P&L</div>
            {quoteGroups.map(({ quoteLabel, formatMoney, totals }) => (
              <QuoteSection key={quoteLabel} label={quoteLabel} mixed={mixed} truncates>
                <div className={`text-base sm:text-lg font-bold truncate ${pnlColorClass(totals.unrealized)}`}>
                  {formatMoney(totals.unrealized, { signed: true })}
                </div>
                <div className="text-xs text-gray-400 wrap-break-word">paper value if sold now</div>
                {totals.unrealizedPriceUnknown && <div className="text-xs text-amber-400 truncate">excludes unpriced funds</div>}
                {totals.expectedCycleGain !== 0 && (
                  <div className="mt-1">
                    <div className="text-xs text-cyan-400 font-mono truncate">{formatMoney(totals.expectedCycleGain, { signed: true })}</div>
                    <div className="text-xs text-gray-400 wrap-break-word">expected when cycles close</div>
                  </div>
                )}
              </QuoteSection>
            ))}
          </Card>
          <Card padding="p-3 sm:p-4" className="min-w-0 overflow-hidden">
            <div className="text-xs text-gray-400 mb-1">{`Total Realized (${quoteGroups.map(g => g.quoteLabel).join(' / ')} + Reserves)`}</div>
            {quoteGroups.map(({ quoteLabel, formatMoney, totals, quoteBreakdown, assetBreakdown }) => (
              <QuoteSection key={quoteLabel} label={quoteLabel} mixed={mixed}>
                <div className={`text-base sm:text-lg font-bold ${totals.reservesPriceUnknown ? 'text-amber-400' : pnlColorClass(totals.realized)}`}>
                  {totals.reservesPriceUnknown ? 'Price unavailable' : formatMoney(totals.realized, { signed: true })}
                </div>
                {Object.entries(quoteBreakdown).map(([quote, amounts]) => (
                  <div key={quote} className="text-xs text-white font-mono truncate">{formatQuote(amounts.realized, quote, { includeUnit: true })}</div>
                ))}
                {Object.entries(assetBreakdown).map(([asset, { qty, usd, priceUnknown }]) => (
                  <div key={asset} className="text-xs text-orange-400 font-mono">{signedPrefix(qty)}{formatAsset(qty, asset)} ({priceUnknown ? 'price unavailable' : formatMoney(usd)})</div>
                ))}
                <div className="text-xs text-gray-400 mt-1">Total Return</div>
                <div className={`text-sm font-mono ${totals.priceUnknown ? 'text-amber-400' : pnlColorClass(totals.totalReturn)}`}>
                  {totals.priceUnknown ? 'Price unavailable' : formatMoney(totals.totalReturn, { signed: true })}
                </div>
              </QuoteSection>
            ))}
          </Card>
          <Card padding="p-3 sm:p-4" className="min-w-0 overflow-hidden">
            <div className="text-xs text-gray-400 mb-1">Deposit-weighted total-return APY</div>
            {quoteGroups.map(({ quoteLabel, formatMoney, quoteBreakdown, projectedCards, weightedApy, annualAssetBreakdown, annualPriceUnknown, totalAnnualLiquid }) => (
              <QuoteSection key={quoteLabel} label={quoteLabel} mixed={mixed}>
                <div className={`text-base sm:text-lg font-bold ${pnlColorClass(weightedApy)}`}>
                  {weightedApy == null ? '—' : `${weightedApy.toFixed(1)}%`}
                </div>
                {projectedCards.some(c => c.isApyClamped) && <div className="text-xs text-amber-300">Includes capped APY</div>}
                {projectedCards.some(c => c.apyBasis === 'simple') && <div className="text-xs text-gray-400">Blends in simple annualised returns (under 30 days)</div>}
                {(annualPriceUnknown || totalAnnualLiquid !== 0) && (
                  <div className="mt-1">
                    <div className="text-xs text-gray-400">Realized run rate</div>
                    <div className={`text-xs sm:text-sm font-mono font-semibold ${annualPriceUnknown ? 'text-amber-400' : pnlColorClass(totalAnnualLiquid)}`}>
                      {annualPriceUnknown ? 'Price unavailable' : `${formatMoney(totalAnnualLiquid)}/yr`}
                    </div>
                    {Object.entries(quoteBreakdown).map(([quote, amounts]) => (
                      <div key={quote} className="text-xs text-white font-mono truncate">{formatQuote(amounts.annual, quote, { includeUnit: true })}</div>
                    ))}
                    {Object.entries(annualAssetBreakdown).map(([asset, { qty, usd, priceUnknown }]) => (
                      <div key={asset} className="text-xs text-orange-400 font-mono">
                        {signedPrefix(qty)}{formatAsset(qty)} {asset} ({priceUnknown ? 'price unavailable' : formatMoney(usd)})
                      </div>
                    ))}
                  </div>
                )}
              </QuoteSection>
            ))}
          </Card>
        </div>
      ) : pendingCount > 0 ? (
        <SummaryBarSkeleton />
      ) : null}

      {unavailableCount > 0 && availableCards.length === 0 && (
        <section
          aria-label="Unavailable funds notice"
          className="mb-6 bg-gray-800 border border-gray-700 border-l-4 border-l-amber-500 rounded-lg px-5 py-4 flex flex-col md:flex-row md:items-center md:justify-between gap-4"
        >
          <div>
            <h2 role="status" className="text-sm font-semibold text-amber-300">
              {plural(unavailableCount, 'fund')} unavailable — totals hidden until live status loads
            </h2>
            <p className="mt-1 text-xs text-gray-300">
              Could not reach the exchange engine or gateway for these funds. Verify the processes are running, then retry.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3 shrink-0">
            <Button variant="primary" size="compact" className="font-medium" onClick={load}>
              Retry All
            </Button>
            <Link
              to="/gateway/logs"
              className={`min-h-11 min-w-11 ${TOUCH_TARGET_RESET} inline-flex items-center justify-center rounded-sm border border-gray-600 hover:border-gray-500 hover:bg-gray-700/60 text-gray-200 text-sm font-medium px-3 py-1.5 transition-colors`}
            >
              Gateway logs
            </Link>
          </div>
        </section>
      )}

      {unavailableCount > 0 && availableCards.length > 0 && (
        <div className="text-sm text-amber-300 mb-4" role="status">{plural(unavailableCount, 'fund')} unavailable; excluded from totals.</div>
      )}

      {pendingCount > 0 && (
        <div className="text-sm text-gray-400 mb-4" role="status">
          Waiting for {plural(pendingCount, 'fund')} to report status.{availableCards.length > 0 ? ' Totals reflect loaded funds.' : ''}
        </div>
      )}

      {/* Fleet triage toolbar */}
      {activeCards.length > 0 && (
        <FleetTriageToolbar
          triageFilter={triageFilter}
          onTriageFilterChange={handleTriageFilterChange}
          triageCounts={triageCounts}
          searchQuery={searchQuery}
          searchInputRef={searchInputRef}
          filtersToggleRef={filtersToggleRef}
          onSearchQueryChange={handleSearchQueryChange}
          exchangeFilter={exchangeFilter}
          onExchangeFilterChange={handleExchangeFilterChange}
          activeExchanges={activeExchanges}
          sortField={sortField}
          sortDir={sortDir}
          onSortFieldChange={handleSortFieldChange}
          onToggleSortDir={handleToggleSortDir}
          viewMode={viewMode}
          onViewModeChange={handleViewModeChange}
        />
      )}

      {/* Contextual bulk action bar */}
      <FleetBulkActionBar
        selectedCount={selectedCards.length}
        selectableVisibleCount={selectableVisibleCards.length}
        allVisibleSelected={allVisibleSelected}
        eligibleCounts={eligibleBulkCounts}
        busy={bulkPending}
        onSelectAllVisible={handleSelectAllVisible}
        onClearSelection={handleClearSelection}
        onAction={handleBulkActionRequest}
      />

      {/* Inline summary banner when a bulk action has partial or full failures */}
      {bulkBanner && (
        <StatusAlert
          tone={bulkBanner.tone}
          aria-label="Bulk action summary"
          className="mb-4 text-xs"
          action={
            <Button
              type="button"
              variant="quiet"
              size="xs"
              onClick={() => setBulkBanner(null)}
              className="shrink-0"
            >
              Dismiss
            </Button>
          }
        >
          <div>
            <div className="font-semibold">{bulkBanner.title}</div>
            {bulkBanner.message && <p className="mt-1">{bulkBanner.message}</p>}
            {bulkBanner.failures?.length > 0 && (
              <ul className="mt-1.5 list-disc pl-4 space-y-0.5">
                {bulkBanner.failures.map((failure) => (
                  <li key={`${failure.exchange}-${failure.pair}`}>
                    <span className="font-medium">{formatExchangeName(failure.exchange)} / {failure.pair}:</span>{' '}
                    {failure.error}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </StatusAlert>
      )}

      <span role="status" className="sr-only">{activeFundsStatus}</span>
      {/* Active funds: empty filter state, Table mode, or Cards mode */}
      {activeCards.length > 0 && visibleActiveCards.length === 0 ? (
        <Card className="mb-4">
          <EmptyState
            title="No funds match the active filters"
            description="Adjust or reset your search, triage, and exchange filters to view all active funds."
            actionLabel="Reset filters"
            onAction={handleResetFilters}
          />
        </Card>
      ) : viewMode === 'table' && visibleActiveCards.length > 0 ? (
        <PanelErrorBoundary
          title="Fleet comparison table"
          resetKeys={tableResetKeys}
          onRetry={load}
        >
          <FleetComparisonTable
            cards={visibleActiveCards}
            sortField={sortField}
            sortDir={sortDir}
            onColumnSort={handleColumnSort}
            onRetryFund={retryFund}
            onRetryAll={load}
            pendingActions={pendingActions}
            onEngineAction={handleEngineAction}
            selectedKeys={selectedKeys}
            onToggleSelect={handleToggleSelect}
            onToggleSelectAll={handleToggleSelectAll}
            selectionDisabled={bulkPending}
          />
        </PanelErrorBoundary>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
          {visibleActiveCards.map((card) => {
            if (card.statusPending || card.statusUnavailable) {
              const disabledReason = getFundSelectionDisabledReason(card, { selectionDisabled: bulkPending })
              return (
            <Card
              key={card.key}
              border={card.statusUnavailable ? 'border-amber-700' : 'border-gray-700'}
              className={card.statusUnavailable ? 'flex flex-col justify-between' : 'min-h-80 flex flex-col justify-between'}
            >
              <div>
                <div className="flex items-center gap-2 min-w-0">
                  <FormCheckbox
                    label={`Select ${formatExchangeName(card.exchange)} ${card.pair}`}
                    labelClassName="sr-only"
                    checked={false}
                    disabled
                    disabledReason={disabledReason}
                    onChange={() => {}}
                  />
                  <span
                    aria-hidden="true"
                    className={`w-7 h-7 flex items-center justify-center rounded-sm shrink-0 ${EXCHANGE_COLORS[card.exchange] || 'bg-gray-600'}`}
                  >
                    {EXCHANGE_ICONS[card.exchange] || '?'}
                  </span>
                  <Link
                    to={`/${card.exchange}/${card.pair}`}
                    title={`${formatExchangeName(card.exchange)} / ${card.pair}`}
                    className={`flex flex-1 items-center gap-1.5 min-w-0 min-h-11 ${TOUCH_TARGET_RESET} text-white hover:text-blue-400 transition-colors`}
                  >
                    <span className="font-medium truncate">{formatExchangeName(card.exchange)}</span>
                    <span className="text-gray-400 shrink-0">/</span>
                    <span className="text-sm text-gray-300 truncate">{card.pair}</span>
                    <ExternalLink className="w-3.5 h-3.5 text-gray-400 shrink-0" />
                  </Link>
                </div>
                {card.statusUnavailable && disabledReason && (
                  <p aria-hidden="true" className="text-2xs text-gray-400 mt-1">
                    {disabledReason}
                  </p>
                )}
                <div className="flex flex-wrap items-center gap-2 mt-2">
                  {card.statusUnavailable ? (() => {
                    const unavailableLabel = card.startup ? START_LABELS[card.startup.state] : 'Status unavailable'
                    const unavailableTarget = resolveRemediationTarget({
                      kind: 'unavailable',
                      startup: card.startup,
                      exchange: card.exchange,
                      pair: card.pair,
                      label: unavailableLabel,
                    })
                    return (
                      <StatusBadge
                        tone={card.startup ? getEngineStatusBadge(card).tone : 'warning'}
                        appearance="soft"
                        size="pill"
                        className="whitespace-nowrap shrink-0"
                        to={unavailableTarget?.to}
                        title={unavailableTarget?.hint}
                        aria-label={unavailableTarget?.ariaLabel}
                        role={unavailableTarget ? undefined : 'status'}
                      >
                        {unavailableLabel}
                      </StatusBadge>
                    )
                  })() : (
                    <LoadingState as="span" message="Loading status…" className="text-xs shrink-0" />
                  )}
                </div>
                {card.statusUnavailable && (
                  <p className="text-xs text-gray-400 mt-3 mb-4 leading-relaxed">
                    {card.startup
                      ? formatOperatorErrorText(card.startup.error, { exchange: card.exchange })
                      : 'Engine offline. Check configuration or logs, then retry.'}
                  </p>
                )}
                {card.statusPending && !card.statusUnavailable && (
                  <FundCardSkeletonBody className="mt-4" />
                )}
              </div>
              {card.statusUnavailable && (
                <div className="border-t border-gray-700 pt-3 flex items-center justify-between gap-2">
                  <Button variant="secondary" size="compact" onClick={load}>
                    Retry
                  </Button>
                  <div className="flex items-center gap-3 text-xs font-medium">
                    <Link
                      to={`/${card.exchange}/${card.pair}/config`}
                      className={`min-h-11 min-w-11 ${TOUCH_TARGET_RESET} inline-flex items-center justify-center text-blue-400 hover:text-blue-300 transition-colors`}
                    >
                      Config
                    </Link>
                    <Link
                      to={`/${card.exchange}/${card.pair}/logs`}
                      className={`min-h-11 min-w-11 ${TOUCH_TARGET_RESET} inline-flex items-center justify-center text-blue-400 hover:text-blue-300 transition-colors`}
                    >
                      Logs
                    </Link>
                  </div>
                </div>
              )}
            </Card>
              )
            }
            return (
              <ActiveFundCardPanel
                key={card.key}
                fundKey={card.key}
                card={card}
                retryFund={retryFund}
                pendingAction={pendingActions[card.key] || null}
                onEngineAction={handleEngineAction}
                selected={selectedKeys.has(card.key)}
                selectionDisabled={bulkPending}
                onToggleSelect={handleToggleSelect}
              />
            )
          })}
        </div>
      )}

      {/* Closed funds section (filtered by active exchange and search filters) */}
      {visibleClosedCards.length > 0 && (
        <div className="mt-6">
          <h2 className="text-sm font-medium text-gray-400 mb-2">{closedFundsHeading}</h2>
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
            {visibleClosedCards.map((card) => (
              <ClosedFundCardPanel
                key={`${card.exchange}-${card.pair}`}
                card={card}
                onRetry={load}
              />
            ))}
          </div>
        </div>
      )}

      {/* Bulk action confirmation dialog */}
      {bulkConfirmPlan && (
        <ConfirmDialog
          title={`${bulkConfirmPlan.spec.label} ${plural(bulkConfirmPlan.ready.length, 'fund')}?`}
          description={bulkConfirmPlan.spec.describeConfirm(bulkConfirmPlan.ready.length)}
          confirmLabel={`${bulkConfirmPlan.spec.label} ${plural(bulkConfirmPlan.ready.length, 'fund')}`}
          busyLabel={bulkConfirmPlan.spec.busyLabel}
          variant={bulkConfirmPlan.spec.variant}
          confirmVariant={bulkConfirmPlan.spec.confirmVariant}
          confirmDisabled={bulkConfirmPlan.ready.length === 0}
          busy={bulkPending}
          onConfirm={handleBulkConfirm}
          onClose={() => setBulkConfirmSnapshot(null)}
        >
          <div className="mb-4 space-y-3 text-xs">
            <div>
              <div className="flex flex-wrap items-center justify-between gap-2 font-medium text-gray-200 mb-1">
                <span>Affected funds ({bulkConfirmPlan.ready.length})</span>
                {bulkConfirmPlan.ready.length > 0 && (
                  <span className="text-gray-400 font-normal">
                    {[
                      bulkConfirmPlan.liveCount > 0 ? `${bulkConfirmPlan.liveCount} Live` : null,
                      bulkConfirmPlan.dryRunCount > 0 ? `${bulkConfirmPlan.dryRunCount} Dry-Run` : null,
                    ].filter(Boolean).join(' · ')}
                  </span>
                )}
              </div>
              {bulkConfirmPlan.ready.length > 0 ? (
                <ul className="max-h-40 overflow-y-auto rounded-sm border border-gray-700 bg-gray-900/70 divide-y divide-gray-700/70">
                  {bulkConfirmPlan.ready.map((target) => (
                    <li key={target.key} className="px-2.5 py-1.5 flex items-center justify-between gap-2 text-gray-200">
                      <span className="font-medium">{formatExchangeName(target.exchange)} / {target.pair}</span>
                      <span className="inline-flex items-center gap-1.5 shrink-0">
                        <StatusBadge
                          tone={target.isDryRun ? 'dryRun' : 'warning'}
                          appearance="soft"
                          size="compact"
                        >
                          {target.isDryRun ? 'Dry-Run' : 'Live'}
                        </StatusBadge>
                        <span className="text-gray-400">
                          {START_LABELS[target.startState] ?? (target.lifecycle === 'draining' ? 'Draining' : target.isRunning ? 'Running' : 'Stopped')}
                        </span>
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <div className="rounded-sm border border-gray-700 bg-gray-900/70 px-2.5 py-2 text-gray-400">
                  None of the confirmed funds remain eligible.
                </div>
              )}
            </div>

            {bulkConfirmPlan.invalidated.length > 0 && (
              <div className="rounded-sm border border-red-700/50 bg-red-950/30 px-2.5 py-2 text-red-200">
                <div className="font-medium mb-1">
                  Changed since opening ({plural(bulkConfirmPlan.invalidated.length, 'fund')}) — will not be sent
                </div>
                <ul className="list-disc pl-4 space-y-0.5 text-red-200">
                  {bulkConfirmPlan.invalidated.map(({ target, reason }) => (
                    <li key={target.key}>
                      {formatExchangeName(target.exchange)} / {target.pair} ({reason})
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {bulkConfirmPlan.skipped.length > 0 && (
              <div className="rounded-sm border border-amber-700/50 bg-amber-950/30 px-2.5 py-2 text-amber-200">
                <div className="font-medium mb-1">
                  Skipped ({plural(bulkConfirmPlan.skipped.length, 'ineligible fund')})
                </div>
                <ul className="list-disc pl-4 space-y-0.5 text-amber-200">
                  {bulkConfirmPlan.skipped.map((skippedTarget) => (
                    <li key={skippedTarget.key}>
                      {formatExchangeName(skippedTarget.exchange)} / {skippedTarget.pair} ({skippedTarget.reason})
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </ConfirmDialog>
      )}

      {cards.length === 0 && !fundsError && (
        <section
          aria-label="Get started"
          className="bg-gray-800 border border-gray-700 rounded-lg p-6 sm:p-8 max-w-2xl mx-auto mt-4"
        >
          <h2 className="text-lg font-semibold text-white">Get started with your first fund</h2>
          <p className="text-sm text-gray-400 mt-1">
            Add a trading pair to configure exchange credentials, review strategy settings, and launch the regime engine.
          </p>
          <ol className="mt-5 grid grid-cols-1 sm:grid-cols-3 gap-3 text-sm">
            <li className="bg-gray-900/60 border border-gray-700/80 rounded-md p-3">
              <div className="text-xs font-medium text-blue-400">1. Add a fund</div>
              <div className="text-xs text-gray-300 mt-1">Pick an exchange, trading pair, and dry-run or live mode.</div>
            </li>
            <li className="bg-gray-900/60 border border-gray-700/80 rounded-md p-3">
              <div className="text-xs font-medium text-blue-400">2. Connect keys &amp; config</div>
              <div className="text-xs text-gray-300 mt-1">Add exchange API keys and review your allocation limits.</div>
            </li>
            <li className="bg-gray-900/60 border border-gray-700/80 rounded-md p-3">
              <div className="text-xs font-medium text-blue-400">3. Start the engine</div>
              <div className="text-xs text-gray-300 mt-1">Launch adaptive trading from the fund dashboard.</div>
            </li>
          </ol>
          <div className="mt-6 flex flex-wrap items-center gap-3">
            <Button variant="primary" size="md" className="font-medium" onClick={onAddFund}>
              Add Fund
            </Button>
            <Link
              to="/keys"
              className={`min-h-11 ${TOUCH_TARGET_RESET} inline-flex items-center justify-center rounded-sm border border-gray-600 hover:border-gray-500 hover:bg-gray-700/60 text-gray-200 text-sm font-medium px-4 py-2 transition-colors`}
            >
              Exchange Keys
            </Link>
          </div>
        </section>
      )}
    </div>
  )
}

const ActiveFundCardPanel = memo(function ActiveFundCardPanel({
  fundKey,
  card,
  retryFund,
  pendingAction,
  onEngineAction,
  selected,
  selectionDisabled,
  onToggleSelect,
}) {
  const resetKeys = useMemo(() => [fundKey], [fundKey])
  const handleRetry = useCallback(() => retryFund(fundKey), [retryFund, fundKey])
  const cardProps = { ...card }
  delete cardProps.key

  return (
    <PanelErrorBoundary
      title={`${formatExchangeName(card.exchange)} / ${card.pair}`}
      compact
      resetKeys={resetKeys}
      onRetry={handleRetry}
    >
      <FundCard
        fundKey={fundKey}
        retryFund={retryFund}
        pendingAction={pendingAction}
        onEngineAction={onEngineAction}
        selected={selected}
        selectionDisabled={selectionDisabled}
        onToggleSelect={onToggleSelect}
        {...cardProps}
      />
    </PanelErrorBoundary>
  )
})

const ClosedFundCardPanel = memo(function ClosedFundCardPanel({ card, onRetry }) {
  const closedKey = `${card.exchange}-${card.pair}`
  const resetKeys = useMemo(() => [closedKey], [closedKey])

  return (
    <PanelErrorBoundary
      title={`${formatExchangeName(card.exchange)} / ${card.pair}`}
      compact
      resetKeys={resetKeys}
      onRetry={onRetry}
    >
      <ClosedFundCard
        card={card}
        icon={EXCHANGE_ICONS[card.exchange] || '?'}
        iconClass={EXCHANGE_COLORS[card.exchange] || 'bg-gray-600'}
      />
    </PanelErrorBoundary>
  )
})

const FundCard = memo(function FundCard({
  retryFund,
  pendingAction,
  onEngineAction,
  selected = false,
  selectionDisabled = false,
  onToggleSelect,
  ...card
}) {
  const engineStatus = getEngineStatusBadge(
    { isRunning: card.isRunning, isDryRun: card.isDryRun, lifecycle: card.lifecycle, engineDown: card.engineDown, startup: card.startup },
    { closedFirst: true, closedTone: 'muted', stoppedLabel: 'Stopped' },
  )
  const regimeColor = REGIME_COLORS[card.regimeMode] || {}
  const healthStyle = HEALTH_COLORS[card.healthMode] || {}
  const healthLabel = healthStyle.label || card.healthMode
  const healthTone = HEALTH_BADGE_TONES[card.healthMode] || 'muted'
  const regimeLabel = regimeColor.label || card.regimeMode
  const regimeTone = REGIME_BADGE_TONES[card.regimeMode] || 'muted'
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
  const { formatMoney, formatPrice, quoteLabel } = quoteFormatters(card.quoteCurrency)
  // Price ticks brighten bodies near their take-profit without re-rendering the scene.
  const celestialPrice = useLivePrice(card.lastPrice)
  const selectable = isFundSelectable(card) && !pendingAction && !selectionDisabled
  const selectionDisabledReason = !selectable
    ? getFundSelectionDisabledReason(card, { pendingAction, selectionDisabled })
    : undefined

  return (
    <Card
      border={selected ? 'border-blue-500/80' : (card.stale ? 'border-amber-700/80' : 'border-gray-700')}
      className="transition-colors block"
    >
      {/* Header: checkbox + icon + name + pair + badges */}
      <div className="flex items-center gap-2 mb-3">
        <FormCheckbox
          label={`Select ${formatExchangeName(card.exchange)} ${card.pair}`}
          labelClassName="sr-only"
          checked={selected}
          disabled={!selectable || !onToggleSelect}
          disabledReason={selectionDisabledReason}
          onChange={(checked) => onToggleSelect?.(card.fundKey, checked)}
        />
        <Link to={`/${card.exchange}/${card.pair}`} className="flex-1 min-w-0 flex items-center justify-between gap-2 hover:opacity-80 transition-opacity">
          <div className="flex items-center gap-2 min-w-0">
            <span className={`w-7 h-7 flex items-center justify-center rounded-sm shrink-0 ${EXCHANGE_COLORS[card.exchange] || 'bg-gray-600'}`}>
              {EXCHANGE_ICONS[card.exchange] || '?'}
            </span>
            <div className="min-w-0 truncate">
              <span className="font-medium text-white">{formatExchangeName(card.exchange)}</span>
              <span className="text-gray-400 mx-1">/</span>
              <span className="text-sm text-gray-300">{card.pair}</span>
            </div>
            {/* eslint-disable-next-line no-restricted-syntax -- icon-only element */}
            <ExternalLink className="w-3.5 h-3.5 text-gray-500 shrink-0" />
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {card.stale && (
              <StatusBadge tone="stale" appearance="soft">
                Status stale
              </StatusBadge>
            )}
            <StatusBadge tone={engineStatus.tone} pulse={engineStatus.pulse}>
              {engineStatus.label}
            </StatusBadge>
          </div>
        </Link>
      </div>

      {/* Stale retry banner */}
      {card.stale && (
        <RetryBanner
          variant="inline"
          tone="warning"
          className="justify-between bg-amber-950/40 border border-amber-700/50 rounded-sm px-2.5 py-1.5 mb-3 text-xs"
          message={card.probeFailed ? 'Status probe failed' : 'Showing last known data (stale)'}
          onRetry={event => {
            event.preventDefault()
            event.stopPropagation()
            retryFund(card.fundKey)
          }}
          size="compact"
        />
      )}

      {/* Status pills */}
      <div className="flex flex-wrap items-center gap-2 mb-3">
        <StatusBadge
          tone={healthTone}
          appearance="soft"
          to={healthTarget?.to}
          title={healthTarget?.hint}
          aria-label={healthTarget?.ariaLabel}
        >
          {healthLabel}
        </StatusBadge>
        {card.regimeMode && (
          <StatusBadge tone={regimeTone} appearance="soft">
            {regimeLabel}
          </StatusBadge>
        )}
        {card.entryBlock && (
          <StatusBadge
            tone="warning"
            appearance="soft"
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
            to={ledgerGapTarget?.to}
            title={ledgerGapTarget?.hint}
            aria-label={ledgerGapTarget?.ariaLabel}
          >
            Ledger gap
          </StatusBadge>
        )}
      </div>

      {card.celestial?.bodies?.length > 0 && (
        <div className="mb-3">
          <PanelErrorBoundary title="Celestial visualization">
            <Suspense fallback={<CelestialLoadingShell compact />}>
              <CelestialVisualization
                celestial={card.celestial}
                pendingOrders={card.pendingOrders}
                maxUsdcDeployed={card.maxUsdcDeployed}
                baseCurrency={card.baseCurrency}
                quoteCurrency={card.quoteCurrency}
                livePrice={celestialPrice}
                compact
              />
            </Suspense>
          </PanelErrorBoundary>
        </div>
      )}

      {/* Live price */}
      <div className="mb-3">
        <div className="text-xs text-gray-400 mb-0.5">Price</div>
        <div className="text-lg font-bold font-mono text-white">
          {card.lastPrice ? formatPrice(card.lastPrice) : '-'}
        </div>
        {card.priceStale && card.lastPrice > 0 && <div className="text-2xs text-gray-400">as of last fill</div>}
      </div>

      {/* Position info */}
      <div className="grid grid-cols-2 gap-x-3 gap-y-2 text-sm mb-3 min-w-0">
        <div className="min-w-0">
          <div className="text-xs text-gray-400">Position</div>
          <div className="text-gray-200 font-mono wrap-break-word">
            {card.totalAssetQty > 0 ? `${formatAsset(card.totalAssetQty)} ${card.baseCurrency}` : '-'}
          </div>
          {card.totalAssetCostBasis > 0 && (
            <div className="text-xs text-gray-400 truncate">{formatMoney(card.totalAssetCostBasis)} cost</div>
          )}
        </div>
        <div className="min-w-0">
          <div className="text-xs text-gray-400">Unrealized P&L</div>
          <div className={`font-mono truncate ${card.totalAssetQty > 0 && card.lastPrice > 0 ? pnlColorClass(card.unrealizedPnL) : 'text-gray-400'}`}>
            {card.totalAssetQty > 0 && card.lastPrice > 0
              ? formatMoney(card.unrealizedPnL, { signed: true })
              : '-'}
          </div>
          {card.totalAssetQty > 0 && card.lastPrice > 0 && (
            <div className={`text-xs ${pnlColorClass(card.unrealizedPct)}`}>
              {signedPrefix(card.unrealizedPct)}{card.unrealizedPct.toFixed(2)}%
            </div>
          )}
          {card.totalAssetQty > 0 && card.lastPrice > 0 && <div className="text-2xs text-gray-400">if sold now</div>}
          {card.expectedCycleGain !== 0 && (
            <div className="text-2xs text-cyan-400 font-mono truncate">{formatMoney(card.expectedCycleGain, { signed: true })} at target</div>
          )}
        </div>
        <div className="min-w-0">
          <div className="text-xs text-gray-400 wrap-break-word">Total Realized ({quoteLabel} + Reserves) {card.totalLiquidValuePercent ? `(${card.totalLiquidValuePercent.toFixed(2)}%)` : ''}</div>
          <div className={`font-mono ${card.reservesPriceUnknown ? 'text-amber-400' : pnlColorClass(card.realizedPnL)}`}>
            {card.reservesPriceUnknown ? 'Price unavailable' : formatMoney(card.realizedPnL, { signed: true })}
          </div>
          <div className="text-xs text-white font-mono truncate">{formatQuote(card.realizedUsdcPnL, card.quoteCurrency, { includeUnit: true })}</div>
          {card.realizedAssetPnL !== 0 && (
            <div className="text-xs text-orange-400">{signedPrefix(card.realizedAssetPnL)}{formatAsset(card.realizedAssetPnL)} {card.baseCurrency} ({card.priceUnknown ? 'price unavailable' : formatMoney(card.reservesValue)})</div>
          )}
        </div>
        <div className="min-w-0">
          <div className="text-xs text-gray-400">Total Return</div>
          <div className={`font-mono ${card.priceUnknown ? 'text-amber-400' : pnlColorClass(card.totalReturn)}`}>
            {card.priceUnknown ? 'Price unavailable' : formatMoney(card.totalReturn, { signed: true })}
          </div>
          <div className="text-xs text-gray-400 mt-1">{apyLabel(card.apyBasis, card.elapsedDays)}</div>
          <div className={`font-mono ${card.priceUnknown ? 'text-amber-400' : card.projectionReady ? pnlColorClass(card.estimatedApy) : 'text-gray-400'}`}>
            {card.priceUnknown ? 'Price unavailable' : card.projectionReady ? `${card.estimatedApy.toFixed(1)}%${card.isApyClamped ? ' (capped)' : ''}` : 'Awaiting 24h'}
          </div>
        </div>
      </div>

      {/* APY & Returns (matching RegimeDashboard) */}
      {(card.engineStartTime || card.isRunning) && (
        <div className="mb-3 pt-2 border-t border-gray-700 text-xs">
          <div className="flex flex-wrap gap-x-3 gap-y-1 text-gray-400 mb-2">
            <span>Deposited: {formatMoney(card.capitalBasis)}</span>
            <span className="text-green-400">Max: {formatMoney(card.maxUsdcDeployed)}</span>
            <span className="text-cyan-400">Avail: {formatMoney(card.availableCapital)}{card.overMax > 0.005 ? ` (over max by ${formatMoney(card.overMax)})` : ''}</span>
          </div>
          <div className="flex flex-wrap gap-x-3 gap-y-1 text-gray-400 mb-2">
            <span>{card.elapsedDays.toFixed(1)}d running</span>
            <span>{card.cyclesPerDay.toFixed(1)} cycles/day</span>
            <span>Buys {card.cycleBuys}/{card.maxCycleBuys}</span>
          </div>
          {card.projectionReady && !card.priceUnknown && <div className="grid grid-cols-2 gap-2">
            <div className="bg-green-900/20 border border-green-700/30 rounded-sm p-1.5 min-w-0 overflow-hidden">
              <div className={`${DARK_TEXT_TOKENS.greenAccent} text-2xs`}>Daily realized run rate</div>
              <div className="font-mono text-xs text-green-400 truncate">
                {formatMoney(card.estimatedDailyUsdc + (card.estimatedDailyAsset * card.lastPrice))}
              </div>
              <div className="text-white text-2xs font-mono truncate">{formatQuote(card.estimatedDailyUsdc, card.quoteCurrency, { includeUnit: true })}</div>
              {card.estimatedDailyAsset !== 0 && (
                <div className="text-orange-400 text-2xs font-mono truncate">
                  {signedPrefix(card.estimatedDailyAsset)}{formatAsset(card.estimatedDailyAsset, card.baseCurrency)} ({formatMoney(card.estimatedDailyAsset * card.lastPrice)})
                </div>
              )}
            </div>
            <div className="bg-cyan-900/20 border border-cyan-700/30 rounded-sm p-1.5 min-w-0 overflow-hidden">
              <div className={`${DARK_TEXT_TOKENS.cyanAccent} text-2xs truncate`}>Annual realized run rate</div>
              <div className="font-mono text-xs text-cyan-400 truncate">
                {formatMoney((card.estimatedDailyUsdc * 365) + (card.estimatedDailyAsset * 365 * card.lastPrice))}/yr
              </div>
              <div className="text-white text-2xs font-mono truncate">{formatQuote(card.estimatedDailyUsdc * 365, card.quoteCurrency, { includeUnit: true })}</div>
              {card.estimatedDailyAsset !== 0 && (
                <div className="text-orange-400 text-2xs font-mono truncate">
                  {signedPrefix(card.estimatedDailyAsset)}{formatAsset(card.estimatedDailyAsset * 365, card.baseCurrency)} ({formatMoney(card.estimatedDailyAsset * 365 * card.lastPrice)})
                </div>
              )}
            </div>
          </div>}
        </div>
      )}

      {/* Footer: cycles + engine controls + quick links */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-gray-400 border-t border-gray-700 pt-2">
        <div className="flex flex-wrap items-center gap-2">
          <span>Cycles: {card.cyclesCompleted}</span>
          {card.bodiesActive > 0 && (
            <span>{card.bodiesActive} active {card.tierSummary ? `(${card.tierSummary})` : ''}</span>
          )}
          <FleetEngineActions
            fundKey={card.fundKey}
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
        </div>
        <div className="flex items-center gap-3 font-medium">
          <Link
            to={`/${card.exchange}/${card.pair}/config`}
            className={`min-h-11 min-w-11 ${TOUCH_TARGET_RESET} inline-flex items-center justify-center text-blue-400 hover:text-blue-300 transition-colors`}
          >
            Config
          </Link>
          <Link
            to={`/${card.exchange}/${card.pair}/transactions`}
            className={`min-h-11 min-w-11 ${TOUCH_TARGET_RESET} inline-flex items-center justify-center text-blue-400 hover:text-blue-300 transition-colors`}
          >
            Transactions
          </Link>
          <Link
            to={`/${card.exchange}/${card.pair}/logs`}
            className={`min-h-11 min-w-11 ${TOUCH_TARGET_RESET} inline-flex items-center justify-center text-blue-400 hover:text-blue-300 transition-colors`}
          >
            Logs
          </Link>
        </div>
      </div>
    </Card>
  )
})

export default Overview
