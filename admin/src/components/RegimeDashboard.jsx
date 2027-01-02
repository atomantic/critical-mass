import ClearableFilterInput from './ui/ClearableFilterInput'
import RetryBanner from './ui/RetryBanner'
import LoadingState from './ui/LoadingState'
import Card from './ui/Card'
import PanelErrorBoundary from './ui/PanelErrorBoundary'
import WorkspaceTabs from './ui/WorkspaceTabs'
import { getPriceDecimals } from '../utils/format.mjs'
import { fieldValue } from '../utils/regimeFieldValue.mjs'
import Button from './ui/Button'
import { useState, useMemo, useCallback, useRef, Suspense } from 'react'
import { lazyRetry } from '../lib/lazyRetry'
import { useLivePrice } from './celestial/livePrice'
import CelestialLoadingShell from './celestial/CelestialLoadingShell'
import { useDerivedDashboardStatus } from './regime/deriveDashboardStatus'
import { FundReturnsContext } from './regime/FundReturnsContext'
import EmptyRegimeState from './regime/EmptyRegimeState'
import AuthDeniedBanner from './regime/AuthDeniedBanner'
import StoppedBanner from './regime/StoppedBanner'
import { useToast } from './useToast'
import { useQueryTab } from '../hooks/useQueryTab'
import { useOwnedResource } from '../hooks/useOwnedResource'
import { getBaseCurrency, getQuoteCurrency } from '../utils/productId.mjs'
import { pairQuery as buildPairQuery } from '../utils/api'
import RegimePriceChart from './charts/RegimePriceChart'
import VolatilityChart from './charts/VolatilityChart'
import RegimeTimeline from './charts/RegimeTimeline'
import {
  CancelLadderConfirmation, CollapseAllConfirmation, ResumeDrawdownConfirmation, RollUpConfirmation,
} from './regime/RegimeActionConfirmations'
import TpEditDialog from './regime/TpEditDialog'
import TpSplitDialog from './regime/TpSplitDialog'
import DcaConvertDialog from './regime/DcaConvertDialog'
import OpenOrdersTable, { REGIME_ORDER_TOUCH_TARGET } from './regime/OpenOrdersTable'
import FilledOrdersSection from './regime/FilledOrdersSection'
import PositionCard from './regime/PositionCard'
import LadderPanel from './regime/LadderPanel'
import BuysPausedBanner from './regime/BuysPausedBanner'
import DrawdownPausedBanner from './regime/DrawdownPausedBanner'
import OpenOrdersSummaryStrip from './regime/OpenOrdersSummaryStrip'
import LegacyDcaPanel from './regime/LegacyDcaPanel'
import VolatilityMetrics from './regime/VolatilityMetrics'
import CumulativePnlCard from './regime/CumulativePnlCard'
import TpOptimizerPanel from './regime/TpOptimizerPanel'
import SizeOptimizerPanel from './regime/SizeOptimizerPanel'
import FillTimeStats from './regime/FillTimeStats'
import RiskLimitsPanel from './regime/RiskLimitsPanel'
import MacroRegimePanel from './regime/MacroRegimePanel'
import ConfigurationSummary from './regime/ConfigurationSummary'
import PlacementIntentsPanel from './regime/PlacementIntentsPanel'
import LongTermBiasPanel from './regime/LongTermBiasPanel'
import { useAggressivenessAdvisoryToast } from './regime/useAggressivenessAdvisoryToast'
import LiveStatusBar from './regime/LiveStatusBar'
import { deriveEntryBlock } from '../utils/deriveEntryBlock.mjs'
import useRegimeDashboardData from './regime/useRegimeDashboardData'
import useDcaConversion from './regime/useDcaConversion'
import useRegimeDashboardActions from './regime/useRegimeDashboardActions'
import { useFundConnectivity, useRegisterFundRetry } from './shell/FundConnectivityContext'
import { useRegisterFillsRefresh } from './shell/FundLedgerHealthContext'
import { formatOperatorErrorText, isTransportError } from '../utils/formatOperatorError.mjs'
import { countLegacyDcaRecords, hasLegacyDcaRecords } from '../../../shared/legacy-dca.mjs'
import { BANNER_PRIORITY } from '../utils/bannerPriority.mjs'
import { START_LABELS } from '../utils/startState.mjs'
import BannerStack from './ui/BannerStack'
import { useRegisterBanners, useReportActiveLegacyDcaFund } from './ui/bannerStackStore'

const CelestialVisualization = lazyRetry(() => import('./celestial/CelestialVisualization'))
const EMPTY_BODIES = []
const EMPTY_FILLS = []
const DASHBOARD_TAB_IDS = ['overview', 'orders', 'analytics']

function ChartPlaceholder({ height, label }) {
  return (
    <LoadingState as={Card} message={label} className="flex items-center justify-center text-xs" style={{ minHeight: height }} />
  )
}

function RegimeDashboard({ exchange = 'coinbase', pair, onStart, starting = false }) {
  const pairQuery = buildPairQuery(pair)
  const { addToast } = useToast()
  const [activeTab, setActiveTab] = useQueryTab(DASHBOARD_TAB_IDS, 'overview')
  const {
    status, config, loading, fillsLoading, chartLoading, chartError, candleError, retryChart, retryCandles, error, statusError: dashboardStatusError, stale, retry, fillsUnavailable, liveFills, fillAggregates, presets, presetsError, retryPresets, isRunning, prevPrice,
    priceHistory, atrHistory, regimeHistory, unreachable, startup, fetchStatus, fetchConfig, fetchFills,
  } = useRegimeDashboardData(exchange, pair, pairQuery)
  const formattedChartError = chartError ? formatOperatorErrorText(chartError, { exchange }) : null
  const formattedCandleError = candleError ? formatOperatorErrorText(candleError, { exchange }) : null
  const formattedPriceChartError = [formattedChartError, formattedCandleError].filter(Boolean).join(' ') || null
  const retryPriceChart = useCallback(() => Promise.all([
    ...(chartError ? [retryChart()] : []),
    ...(!chartError && candleError ? [retryCandles()] : []),
  ]), [chartError, candleError, retryChart, retryCandles])
  const { shellBannerActive, statusError } = useFundConnectivity()
  const forceRefreshFills = useCallback(() => fetchFills({ force: true }), [fetchFills])
  useRegisterFundRetry(retry)
  useRegisterFillsRefresh(forceRefreshFills)
  const shellHandlesOffline = shellBannerActive && unreachable
  const shellCoversError = shellBannerActive && (
    unreachable
    || (Boolean(statusError) && error === statusError)
    || isTransportError(error)
  )
  const {
    dcaState, dcaStateError, retryDcaState, convertPreview, converting, showConvertConfirm, setShowConvertConfirm,
    handlePreviewConvert, handleExecuteConvert,
  } = useDcaConversion({ exchange, pairQuery, status, isRunning, addToast, fetchStatus, fetchFills })
  const {
    rollUpConfirm, setRollUpConfirm, rollingUp, collapseAllConfirm,
    setCollapseAllConfirm, drawdownResumeConfirm, setDrawdownResumeConfirm,
    resumingDrawdown, drawdownResumeError, resumingAuth,
    collapsingAll, resettingCycle,
    tpEditModal, setTpEditModal, settingTp, tpError, cancellingLadder,
    cancelLadderConfirm, setCancelLadderConfirm, handleResumeDrawdown, handleResumeFromAuthDenied,
    handleRollUp, handleCollapseAll, handleResetCycle, handleSetTp, handleClearManualTp,
    handleCancelLadder, handleExecuteCancelLadder,
    splitTp, setSplitTp, splittingTp, splitTpError, handleSplitTp,
  } = useRegimeDashboardActions({ exchange, pairQuery, addToast, fetchStatus, fetchConfig, fetchFills })
  const [openSearchId, setOpenSearchId] = useState('')
  const [dismissedChecklist, setDismissedChecklist] = useState(false)
  const openSearchRef = useRef(null)
  // The empty state's Clear filter goes away with the filter, so focus the field.
  const clearOpenSearch = useCallback(() => {
    setOpenSearchId('')
    openSearchRef.current?.focus()
  }, [])
  const handleTabChange = useCallback((nextTab) => {
    setActiveTab(nextTab)
    setOpenSearchId('')
  }, [setActiveTab])
  const {
    isDryRun, market, position, regime, health, dryRunState, pendingOrdersList, placementIntents,
    buysPaused, isDrainingOrClosed, apy, tpOptimizer, sizeOptimizer, risk, riskPosition, riskConfig, macroConfig,
  } = useDerivedDashboardStatus(status, config)
  const { realizedReturn, unattributedReturn, reservesValue, priceUnknown } = apy
  const lastPrice = market.lastPrice
  const fundReturns = useMemo(() => ({ realizedReturn, unattributedReturn, reservesValue, priceUnknown, lastPrice }),
    [realizedReturn, unattributedReturn, reservesValue, priceUnknown, lastPrice])
  // The celestial scene reads the price from a stable cell, so ticks never re-render it.
  const celestialPrice = useLivePrice(lastPrice)
  // The status frame carries buy counts only. Read the rows while Open Orders is
  // on screen, and again only when a body changes.
  const bodies = status?.celestial?.bodies || EMPTY_BODIES
  const bodySignature = bodies.map(b => `${b.id}:${b.buyOrderCount}:${b.costBasis}`).join('|')
  const bodyBuysRead = useOwnedResource(`/api/${exchange}/regime/body-buys${pairQuery}`, {
    refreshKey: bodySignature,
    enabled: activeTab === 'orders' && bodies.some(b => b.buyOrderCount > 0),
    errorMessage: 'Could not load the buys behind each sell order.',
  })
  // Clicking a body filters Open Orders to its take-profit and opens the Orders & Execution tab.
  const selectCelestialBody = useCallback((body) => {
    if (!body?.tpOrderId) return
    setOpenSearchId(current => (current === body.tpOrderId ? '' : body.tpOrderId))
    setActiveTab('orders')
  }, [setActiveTab])
  const openOrdersTab = useCallback(() => handleTabChange('orders'), [handleTabChange])
  const openDrawdownResume = useCallback(() => setDrawdownResumeConfirm(true), [setDrawdownResumeConfirm])
  const closeCancelLadder = useCallback(() => setCancelLadderConfirm(false), [setCancelLadderConfirm])
  const closeCollapseAll = useCallback(() => setCollapseAllConfirm(false), [setCollapseAllConfirm])
  const closeDrawdownResume = useCallback(() => setDrawdownResumeConfirm(false), [setDrawdownResumeConfirm])
  const closeRollUp = useCallback(() => setRollUpConfirm(null), [setRollUpConfirm])
  const closeSplitTp = useCallback(() => setSplitTp(null), [setSplitTp])
  const closeConvertConfirm = useCallback(() => setShowConvertConfirm(false), [setShowConvertConfirm])
  useAggressivenessAdvisoryToast({
    aggressiveness: status?.aggressiveness,
    config,
    presets,
    exchange,
    pairQuery,
    addToast,
  })

  const hasStatus = Boolean(status)
  const statusSilent = Boolean(status?.statusSilent)
  const marketStale = Boolean(market.stale)
  const hasPriceOrPosition = Boolean(market.lastPrice > 0 || position.totalAsset > 0)
  const asset = getBaseCurrency(config?.productId || pair)
  const quoteCurrency = getQuoteCurrency(config?.productId || pair)

  const legacyDcaCounts = !loading && isRunning === false && dcaState ? countLegacyDcaRecords(dcaState) : null
  const legacyDcaHasRecords = !loading && isRunning === false && hasLegacyDcaRecords(legacyDcaCounts)
  const legacyDcaPanelActive = !loading && isRunning === false && Boolean(dcaStateError || legacyDcaHasRecords)
  const activeLegacyFundKey = legacyDcaHasRecords && exchange && (pair || config?.productId)
    ? `${String(exchange).toLowerCase()}/${pair || config?.productId}`
    : null
  useReportActiveLegacyDcaFund(activeLegacyFundKey)

  const cycleBuys = position.cycleBuys
  const maxCycleBuys = config?.maxCycleBuys
  const cycleResetHours = fieldValue(config, 'cycleResetHours')
  const isDrawdownPaused = Boolean(risk?.isDrawdownPaused)
  const currentDrawdownPercent = risk?.currentDrawdownPercent
  const maxDrawdownPercent = fieldValue(riskConfig, 'maxDrawdownPercent')
  const equityDepleted = Boolean(risk?.equityDepleted)
  const drawdownResetHours = risk?.drawdownResetHours
  const drawdownPair = pair || config?.productId
  const fundLifecycle = status?.lifecycle?.lifecycle
  const canInlineStart = Boolean(onStart)
    && hasStatus
    && isRunning === false
    && !unreachable
    && !status?.engineDown
    && !statusSilent
    && !statusError
    && !dashboardStatusError
    && fundLifecycle !== 'closed'

  const dashboardBanners = useMemo(() => {
    const banners = []
    if (loading) {
      if (!shellHandlesOffline && unreachable) {
        banners.push({
          id: 'dashboard-unreachable',
          priority: BANNER_PRIORITY.ENGINE_UNREACHABLE,
          label: 'Engine unreachable',
          element: (
            <StoppedBanner
              hasStatus={hasStatus}
              statusSilent={statusSilent}
              marketStale={marketStale}
              unreachable={unreachable}
              exchange={exchange}
              pair={drawdownPair}
            />
          ),
        })
      }
      return banners
    }

    if (error && !shellCoversError) {
      banners.push({
        id: 'dashboard-error',
        priority: BANNER_PRIORITY.DASHBOARD_ERROR,
        label: 'Status error',
        element: (
          <RetryBanner
            className=""
            message={<>{formatOperatorErrorText(error, { exchange })}. {stale && 'Showing last good data (stale). '}</>}
            onRetry={retry}
            size="inline"
            buttonVariant="link"
          />
        ),
      })
    }

    const effectiveUnreachable = shellHandlesOffline ? false : unreachable
    if (effectiveUnreachable) {
      banners.push({
        id: 'dashboard-unreachable',
        priority: BANNER_PRIORITY.ENGINE_UNREACHABLE,
        label: 'Engine unreachable',
        element: (
          <StoppedBanner
            hasStatus={hasStatus}
            isRunning={Boolean(isRunning)}
            statusSilent={statusSilent}
            marketStale={marketStale}
            hasPriceOrPosition={hasPriceOrPosition}
            unreachable
            showStopped
            exchange={exchange}
            pair={drawdownPair}
          />
        ),
      })
    } else if (startup && !unreachable) {
      banners.push({
        id: 'engine-start',
        priority: BANNER_PRIORITY.ENGINE_STOPPED,
        label: START_LABELS[startup.state],
        element: <StoppedBanner startup={startup} unreachable={false} exchange={exchange} pair={drawdownPair} />,
      })
    } else if (hasStatus && isRunning === false && hasPriceOrPosition) {
      banners.push({
        id: 'engine-stopped',
        priority: BANNER_PRIORITY.ENGINE_STOPPED,
        label: 'Engine stopped',
        element: (
          <StoppedBanner
            hasStatus={hasStatus}
            isRunning={false}
            statusSilent={statusSilent}
            marketStale={marketStale}
            hasPriceOrPosition={hasPriceOrPosition}
            lifecycle={fundLifecycle}
            unreachable={false}
            showStopped
            exchange={exchange}
            pair={drawdownPair}
            onStart={canInlineStart ? onStart : undefined}
            starting={starting}
          />
        ),
      })
    }

    if (health.mode === 'AUTH_DENIED') {
      banners.push({
        id: 'auth-denied',
        priority: BANNER_PRIORITY.AUTH_DENIED,
        label: health.denialScope === 'orders' ? 'New orders refused' : 'API key denied',
        element: (
          <AuthDeniedBanner
            health={health}
            exchange={exchange}
            pair={drawdownPair}
            handleResumeFromAuthDenied={handleResumeFromAuthDenied}
            resumingAuth={resumingAuth}
          />
        ),
      })
    }

    if (buysPaused) {
      banners.push({
        id: 'buys-paused',
        priority: BANNER_PRIORITY.BUYS_PAUSED,
        label: 'Buys paused',
        element: (
          <BuysPausedBanner
            buysPaused={buysPaused}
            cycleBuys={cycleBuys}
            maxCycleBuys={maxCycleBuys}
            isRunning={isRunning}
            isDrainingOrClosed={isDrainingOrClosed}
            onResetCycle={handleResetCycle}
            resettingCycle={resettingCycle}
            cycleResetHours={cycleResetHours}
            exchange={exchange}
            pair={drawdownPair}
          />
        ),
      })
    }

    if (isDrawdownPaused) {
      banners.push({
        id: 'drawdown-paused',
        priority: BANNER_PRIORITY.DRAWDOWN_PAUSED,
        label: 'Drawdown pause',
        element: (
          <DrawdownPausedBanner
            isDrawdownPaused
            currentDrawdownPercent={currentDrawdownPercent}
            maxDrawdownPercent={maxDrawdownPercent}
            equityDepleted={equityDepleted}
            drawdownResetHours={drawdownResetHours}
            exchange={exchange}
            pair={drawdownPair}
            onRequestResume={openDrawdownResume}
          />
        ),
      })
    }

    if (legacyDcaPanelActive) {
      banners.push({
        id: 'legacy-dca-panel',
        priority: BANNER_PRIORITY.LEGACY_DCA_PANEL,
        label: 'Simple DCA conversion',
        element: (
          <PanelErrorBoundary title="Convert DCA">
            <LegacyDcaPanel
              isRunning={isRunning}
              dcaState={dcaState}
              dcaStateError={dcaStateError}
              retryDcaState={retryDcaState}
              handlePreviewConvert={handlePreviewConvert}
            />
          </PanelErrorBoundary>
        ),
      })
    }

    return banners
  }, [
    loading,
    shellHandlesOffline,
    unreachable,
    hasStatus,
    statusSilent,
    marketStale,
    error,
    shellCoversError,
    exchange,
    stale,
    retry,
    startup,
    isRunning,
    hasPriceOrPosition,
    fundLifecycle,
    canInlineStart,
    onStart,
    starting,
    health,
    handleResumeFromAuthDenied,
    resumingAuth,
    buysPaused,
    cycleBuys,
    maxCycleBuys,
    isDrainingOrClosed,
    handleResetCycle,
    resettingCycle,
    cycleResetHours,
    isDrawdownPaused,
    currentDrawdownPercent,
    maxDrawdownPercent,
    equityDepleted,
    drawdownResetHours,
    drawdownPair,
    openDrawdownResume,
    legacyDcaPanelActive,
    dcaState,
    dcaStateError,
    retryDcaState,
    handlePreviewConvert,
  ])

  const registeredInParentStack = useRegisterBanners('regime-dashboard', dashboardBanners)

  const unresolvedCount = !isDryRun ? placementIntents.length : 0
  const dashboardTabs = useMemo(() => [
    { id: 'overview', label: 'Overview' },
    {
      id: 'orders',
      label: 'Orders & Execution',
      badge: unresolvedCount > 0 ? {
        count: unresolvedCount,
        tone: 'warning',
        ariaLabel: `${unresolvedCount} unresolved ${unresolvedCount === 1 ? 'placement' : 'placements'}`,
      } : null,
    },
    {
      id: 'analytics',
      label: 'Analytics & Risk',
      badge: risk?.isDrawdownPaused ? {
        count: 1,
        tone: 'warning',
        ariaLabel: 'Drawdown pause active',
      } : null,
    },
  ], [unresolvedCount, risk?.isDrawdownPaused])

  if (loading) {
    return (
      <>
        {!registeredInParentStack && <BannerStack items={dashboardBanners} />}
        <div className="flex items-center justify-center h-64">
          <LoadingState message="Loading regime engine status..." />
        </div>
      </>
    )
  }

  const priceDecimals = getPriceDecimals(market.lastPrice)
  const hasFundActivity = Boolean(
    position.totalAsset
    || position.cyclesCompleted
    || position.cycleBuys
    || apy?.engineStartTime
    || pendingOrdersList.length > 0
    || liveFills.length > 0
    || (dryRunState?.filledOrders?.length ?? 0) > 0,
  )
  const isUnstartedStopped = Boolean(status && !error && !isRunning && !hasFundActivity)
  const isEmptyState = Boolean(isUnstartedStopped && !dismissedChecklist)

  const openOrdersCard = (
    <Card>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 mb-3">
        <h2 className="text-sm font-medium text-gray-400">Open Orders</h2>
        <div className="flex flex-wrap items-center gap-2">
          {isDryRun && <span className="text-xs text-purple-400">(Simulated)</span>}
          {status?.isRunning && (status.position?.ladderActive || (status.entryMode ?? status.config?.entryMode) === 'ladder') && (
            <Button
              onClick={handleCancelLadder}
              disabled={cancellingLadder}
              variant="destructive" size="xs" touchTarget="always" className={REGIME_ORDER_TOUCH_TARGET}
            >
              {cancellingLadder ? 'Cancelling…' : 'Cancel Ladder → Single Orders'}
            </Button>
          )}
          {status?.isRunning && (status?.celestial?.bodies?.length || 0) >= 2 && (
            <Button
              onClick={() => setCollapseAllConfirm(true)}
              disabled={collapsingAll}
              title="Cancel all body TP orders, combine into one body, place a single TP"
              variant="caution" size="xs" touchTarget="always" className={REGIME_ORDER_TOUCH_TARGET}
            >
              {collapsingAll ? 'Collapsing…' : `Collapse All (${status.celestial.bodies.length})`}
            </Button>
          )}
          {pendingOrdersList.length > 0 && (
            <ClearableFilterInput
              ref={openSearchRef}
              aria-label="Filter open orders by ID"
              value={openSearchId}
              onChange={setOpenSearchId}
              onClear={clearOpenSearch}
              placeholder="Filter by ID…"
              clearLabel="Clear order ID filter"
              className="w-36"
            />
          )}
        </div>
      </div>
      {/* Rebuild Ladder toggle + settings/preview panel — kept out of the
          buttons row above so opening it never shifts Cancel Ladder /
          Collapse All / the order filter input. */}
      <LadderPanel
        quoteCurrency={quoteCurrency}
        config={config}
        running={Boolean(isRunning)}
        entryMode={status?.entryMode}
        entryModeOverride={status?.entryModeOverride}
        statusConfig={status?.config}
        exchange={exchange}
        pairQuery={pairQuery}
        addToast={addToast}
        fetchConfig={fetchConfig}
        fetchStatus={fetchStatus}
        onSingleOrders={handleCancelLadder}
      />
      {bodyBuysRead.error && (
        <RetryBanner
          message={formatOperatorErrorText(bodyBuysRead.error, { exchange })}
          onRetry={bodyBuysRead.reload}
          size="inline"
          buttonVariant="link"
        />
      )}
      <OpenOrdersTable
        exchange={exchange}
        pair={pair || config?.productId}
        bodyBuys={bodyBuysRead.data?.bodyBuys}
        quoteCurrency={quoteCurrency}
        fillsLoading={fillsLoading}
        pendingOrdersList={pendingOrdersList}
        liveFills={fillAggregates?.openFillsTruncated ? EMPTY_FILLS : fillAggregates?.openFills || liveFills}
        openFillsTruncated={fillAggregates?.openFillsTruncated}
        dryRunFilled={dryRunState?.filledOrders}
        isDryRun={isDryRun}
        celestialBodies={bodies}
        asset={asset}
        isRunning={isRunning}
        openSearchId={openSearchId}
        onClearSearch={clearOpenSearch}
        setTpEditModal={setTpEditModal}
        setRollUpConfirm={setRollUpConfirm}
        setSplitTp={setSplitTp}
      />
    </Card>
  )

  const transactionsPath = exchange && (pair || config?.productId)
    ? `/${exchange}/${pair || config?.productId}/transactions`
    : undefined

  const filledOrdersPanel = (
    <PanelErrorBoundary title="Filled orders">
      <FilledOrdersSection
        exchange={exchange}
        pair={pair || config?.productId}
        quoteCurrency={quoteCurrency}
        fillsLoading={fillsLoading}
        fillsUnavailable={fillsUnavailable}
        engineOffline={shellHandlesOffline}
        retry={retry}
        liveFills={liveFills}
        fillAggregates={fillAggregates}
        isDryRun={isDryRun}
        dryRunFilled={dryRunState?.filledOrders}
        pendingOrdersList={pendingOrdersList}
        asset={asset}
        transactionsPath={transactionsPath}
      />
    </PanelErrorBoundary>
  )

  return (
    <FundReturnsContext value={fundReturns}>
    <div className="space-y-6">
      {!registeredInParentStack && <BannerStack items={dashboardBanners} className="mb-0" />}

      {isEmptyState ? (
        <>
          <EmptyRegimeState
            exchange={exchange}
            pair={pair}
            isDryRun={isDryRun}
            lifecycle={status?.lifecycle?.lifecycle}
            unreachable={unreachable}
            onStart={onStart}
            starting={starting}
            hasMarketPrice={Boolean(market.lastPrice > 0)}
            onDismiss={() => setDismissedChecklist(true)}
          />
          {/* A fund with no price or position still shows the backfilled candle history. */}
          {priceHistory.length > 0 && (
            <PanelErrorBoundary title="Price chart">
              <RegimePriceChart quoteCurrency={quoteCurrency} priceData={priceHistory} regimeData={regimeHistory} anchorPrice={position.anchorPrice} kFactor={config?.kFactor} height={280} />
            </PanelErrorBoundary>
          )}
          {filledOrdersPanel}
        </>
      ) : status ? (
        <>
          {isUnstartedStopped && dismissedChecklist && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-gray-700 bg-gray-800/80 px-4 py-2.5 text-xs text-gray-300">
              <span>Inspecting live market data for an unstarted fund.</span>
              <Button variant="secondary" size="compact" onClick={() => setDismissedChecklist(false)}>
                Show setup checklist
              </Button>
            </div>
          )}
          {/* Live Status Bar pinned above workspace tabs */}
          <PanelErrorBoundary title="Live status">
            <LiveStatusBar exchange={exchange} pair={pair} quoteCurrency={quoteCurrency} asset={asset} market={market} position={position} config={config}
              prevPrice={prevPrice} health={health} regime={regime} celestial={status?.celestial}
              macro={status?.macro} aggressiveness={status?.aggressiveness} entryMode={status?.entryMode} singleOrders={status?.entryGate?.singleOrders} ladder={status?.ladder} autoSwitch={status?.autoSwitch}
              entryBlock={deriveEntryBlock(status, config)} maxIntervalMs={status?.entryGate?.maxIntervalMs} sizeIsZero={status?.entryGate?.sizeIsZero}
              minimumBuy={status?.entryGate?.minimumBuy} dailyBuy={status?.entryGate?.dailyBuy} />
          </PanelErrorBoundary>

          {/* Task-based dashboard workspace tabs */}
          <WorkspaceTabs
            label="Dashboard sections"
            idPrefix="dashboard-tab"
            tabs={dashboardTabs}
            activeTab={activeTab}
            onChange={handleTabChange}
          />

          {/* Overview Tab: Live position, celestial scene, price chart, regime timeline, config summary, and open orders */}
          {activeTab === 'overview' && (
            <div
              id="dashboard-tab-panel-overview"
              role="tabpanel"
              aria-labelledby="dashboard-tab-overview"
              className="space-y-6"
            >
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 lg:gap-6">
                <div className="lg:col-span-5 space-y-4">
                  {/* 3D Celestial Visualization kept above the fold over Position */}
                  {status?.celestial && (
                    <PanelErrorBoundary title="Celestial visualization">
                      <Suspense
                        fallback={
                          <CelestialLoadingShell
                            hasSceneContent={Boolean(
                              status.celestial?.bodies?.length ||
                              pendingOrdersList.some(o => o.side === 'buy' && o.status === 'open')
                            )}
                            showBodyFilter={Boolean(status.celestial?.bodies?.some(b => b.tpOrderId))}
                          />
                        }
                      >
                        <CelestialVisualization
                          celestial={status.celestial}
                          pendingOrders={pendingOrdersList}
                          maxUsdcDeployed={config?.maxUsdcDeployed}
                          baseCurrency={asset}
                          quoteCurrency={quoteCurrency}
                          livePrice={celestialPrice}
                          onBodySelect={selectCelestialBody}
                          selectedTpOrderId={openSearchId}
                        />
                      </Suspense>
                    </PanelErrorBoundary>
                  )}

                  <PanelErrorBoundary title="Position">
                    <PositionCard
                      quoteCurrency={quoteCurrency}
                      position={position}
                      apy={apy}
                      market={market}
                      celestial={status?.celestial}
                      config={config}
                      asset={asset}
                      isDryRun={isDryRun}
                      dryRunState={dryRunState}
                      exchange={exchange}
                      pairQuery={pairQuery}
                      fetchConfig={fetchConfig}
                      fetchStatus={fetchStatus}
                      addToast={addToast}
                    />
                  </PanelErrorBoundary>
                </div>

                <div className="lg:col-span-7 space-y-4">
                  <PanelErrorBoundary title="Regime timeline">
                    {chartLoading ? <ChartPlaceholder height={60} label="Loading regime timeline..." /> : <RegimeTimeline data={regimeHistory} currentRegime={regime} height={60} />}
                  </PanelErrorBoundary>

                  <PanelErrorBoundary title="Price chart">
                    {chartLoading ? <ChartPlaceholder height={280} label="Loading price history..." /> : <RegimePriceChart
                      quoteCurrency={quoteCurrency}
                      priceData={priceHistory}
                      regimeData={regimeHistory}
                      currentPrice={priceHistory.length ? undefined : market.lastPrice}
                      anchorPrice={position.anchorPrice}
                      atr={atrHistory.length ? atrHistory.at(-1).atr1m : market.atr1m}
                      kFactor={config?.kFactor}
                      height={280}
                      error={formattedPriceChartError}
                      onRetry={retryPriceChart}
                    />}
                  </PanelErrorBoundary>

                  <PanelErrorBoundary title="Configuration summary">
                    <ConfigurationSummary
                      config={config}
                      entryMode={status?.entryMode}
                      quoteCurrency={quoteCurrency}
                      exchange={exchange}
                      pair={pair || config?.productId}
                      presets={presets}
                    />
                  </PanelErrorBoundary>
                </div>
              </div>

              <OpenOrdersSummaryStrip
                pendingOrdersList={pendingOrdersList}
                celestialBodies={bodies}
                isDryRun={Boolean(isDryRun)}
                unresolvedCount={unresolvedCount}
                onOpenOrders={openOrdersTab}
              />
            </div>
          )}

          {/* Orders & Execution Tab: Open orders, placement intents, and filled order history */}
          {activeTab === 'orders' && (
            <div
              id="dashboard-tab-panel-orders"
              role="tabpanel"
              aria-labelledby="dashboard-tab-orders"
              className="space-y-4"
            >
              {openOrdersCard}

              <PanelErrorBoundary title="Placement intents">
                <PlacementIntentsPanel quoteCurrency={quoteCurrency} placementIntents={placementIntents} asset={asset} exchange={exchange} pair={pair || config?.productId} pairQuery={pairQuery} addToast={addToast} fetchStatus={fetchStatus} fetchFills={fetchFills} />
              </PanelErrorBoundary>

              {filledOrdersPanel}
            </div>
          )}

          {/* Analytics & Risk Tab: Volatility, optimizers, fill stats, risk limits, P&L, macro regime, and long-term bias */}
          {activeTab === 'analytics' && (
            <div
              id="dashboard-tab-panel-analytics"
              role="tabpanel"
              aria-labelledby="dashboard-tab-analytics"
              className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 lg:gap-6"
            >
              <div className="space-y-4">
                <PanelErrorBoundary title="Volatility metrics">
                  <VolatilityMetrics market={market} quoteCurrency={quoteCurrency} />
                </PanelErrorBoundary>

                <PanelErrorBoundary title="Volatility chart">
                  {chartLoading ? <ChartPlaceholder height={200} label="Loading volatility history..." /> : (
                    <VolatilityChart
                      quoteCurrency={quoteCurrency}
                      atrData={atrHistory}
                      regimeData={regimeHistory}
                      height={200}
                      error={formattedChartError}
                      onRetry={retryChart}
                    />
                  )}
                </PanelErrorBoundary>

                <PanelErrorBoundary title="Fill time stats">
                  <FillTimeStats fillTimeStats={status?.fillTimeStats} effectiveStaleMs={status?.effectiveStaleMs} pendingEntryStaleMs={status?.pendingEntryStaleMs} orderStaleMs={config?.orderStaleMs} />
                </PanelErrorBoundary>
              </div>

              <div className="space-y-4">
                <PanelErrorBoundary title="Cumulative P&L">
                  <CumulativePnlCard
                    quoteCurrency={quoteCurrency}
                    isDryRun={Boolean(isDryRun)}
                    dryRunFilled={isDryRun ? dryRunState.filledOrders : undefined}
                    fillAggregates={fillAggregates}
                    fillsLoading={fillsLoading}
                    fillsUnavailable={fillsUnavailable}
                  />
                </PanelErrorBoundary>

                <PanelErrorBoundary title="Risk limits">
                  <RiskLimitsPanel quoteCurrency={quoteCurrency} risk={risk} position={riskPosition} config={riskConfig} committedUsdc={status?.ladder?.committedUsdc} dailyBuy={status?.entryGate?.dailyBuy} asset={asset} exchange={exchange} pair={pair || config?.productId} setDrawdownResumeConfirm={setDrawdownResumeConfirm} />
                </PanelErrorBoundary>

                <PanelErrorBoundary title="TP auto-management">
                  <TpOptimizerPanel tpOptimizer={tpOptimizer} />
                </PanelErrorBoundary>

                <PanelErrorBoundary title="Size auto-management">
                  <SizeOptimizerPanel sizeOptimizer={sizeOptimizer} quoteCurrency={quoteCurrency} />
                </PanelErrorBoundary>
              </div>

              <div className="space-y-4">
                <PanelErrorBoundary title="Macro regime">
                  <MacroRegimePanel config={macroConfig} macro={status?.macro} quoteCurrency={quoteCurrency} />
                </PanelErrorBoundary>

                <PanelErrorBoundary title="Recommended aggressiveness">
                  <LongTermBiasPanel
                    bias={status.macro?.longTermBias}
                    aggressiveness={status.aggressiveness}
                    isRunning={isRunning}
                    config={config}
                    presets={presets}
                    presetsError={presetsError}
                    onRetryPresets={retryPresets}
                    exchange={exchange}
                    pairQuery={pairQuery}
                    onConfigUpdate={fetchConfig}
                    addToast={addToast}
                  />
                </PanelErrorBoundary>
              </div>
            </div>
          )}
        </>
      ) : (
        filledOrdersPanel
      )}

      {/* Operational confirmations: each reads only its own state from the action hooks */}
      <CancelLadderConfirmation
        open={cancelLadderConfirm}
        busy={cancellingLadder}
        orderCount={status?.position?.pendingLadderOrders?.length || 0}
        onClose={closeCancelLadder}
        onConfirm={handleExecuteCancelLadder}
      />
      <CollapseAllConfirmation
        open={collapseAllConfirm}
        busy={collapsingAll}
        bodyCount={status?.celestial?.bodies?.length || 0}
        recoveryTargetsEnabled={!isDryRun && macroConfig?.recoveryTargetsEnabled === true}
        onClose={closeCollapseAll}
        onConfirm={handleCollapseAll}
      />
      <ResumeDrawdownConfirmation
        open={drawdownResumeConfirm}
        busy={resumingDrawdown}
        error={drawdownResumeError}
        onClose={closeDrawdownResume}
        onConfirm={handleResumeDrawdown}
      />
      <RollUpConfirmation
        rollUp={rollUpConfirm}
        busy={rollingUp}
        onClose={closeRollUp}
        onConfirm={handleRollUp}
      />
      <TpSplitDialog split={splitTp} exchange={exchange} pairQuery={pairQuery} busy={splittingTp} error={splitTpError} onClose={closeSplitTp} onConfirm={handleSplitTp} quoteCurrency={quoteCurrency} asset={asset} />
      <TpEditDialog tp={tpEditModal} setTp={setTpEditModal} busy={settingTp} error={tpError} onSubmit={handleSetTp} onClearManual={handleClearManualTp} priceDecimals={priceDecimals} quoteCurrency={quoteCurrency} />
      <DcaConvertDialog
        preview={showConvertConfirm ? convertPreview : null}
        busy={converting}
        onClose={closeConvertConfirm}
        onConfirm={handleExecuteConvert}
      />
    </div>
    </FundReturnsContext>
  )
}

export default RegimeDashboard
