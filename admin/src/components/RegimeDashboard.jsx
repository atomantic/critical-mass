import { inputClassName } from './ui/FormControls'
import RetryBanner from './ui/RetryBanner'
import LoadingState from './ui/LoadingState'
import Card from './ui/Card'
import PanelErrorBoundary from './ui/PanelErrorBoundary'
import { getPriceDecimals } from '../utils/format.mjs'
import Button from './ui/Button'
import React, { useState, useMemo, useCallback, lazy, Suspense } from 'react'
import { useLivePrice } from './celestial/livePrice'
import { useDerivedDashboardStatus } from './regime/deriveDashboardStatus'
import { FundReturnsContext } from './regime/FundReturnsContext'
import EmptyRegimeState from './regime/EmptyRegimeState'
import AuthDeniedBanner from './regime/AuthDeniedBanner'
import StoppedBanner from './regime/StoppedBanner'
import { useToast } from './useToast'
import { getBaseCurrency, getQuoteCurrency } from '../utils/productId.mjs'
import { pairQuery as buildPairQuery } from '../utils/api'
import { apiPost, describeMutationFailure } from '../utils/apiClient'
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
import FillRecalculation from './regime/FillRecalculation'
import PositionCard from './regime/PositionCard'
import LadderPanel from './regime/LadderPanel'
import BuysPausedBanner from './regime/BuysPausedBanner'
import PositionCoverageBanner from './regime/PositionCoverageBanner'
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
import LiveStatusBar from './regime/LiveStatusBar'
import { deriveEntryBlock } from '../utils/deriveEntryBlock.mjs'
import useRegimeDashboardData from './regime/useRegimeDashboardData'
import useDcaConversion from './regime/useDcaConversion'
import useRegimeDashboardActions from './regime/useRegimeDashboardActions'

const CelestialVisualization = lazy(() => import('./celestial/CelestialVisualization'))
const EMPTY_BODIES = []
const EMPTY_FILLS = []

function ChartPlaceholder({ height, label }) {
  return (
    <LoadingState as={Card} message={label} className="flex items-center justify-center text-xs" style={{ minHeight: height }} />
  )
}

function RegimeDashboard({ exchange = 'coinbase', pair, onStart, starting = false }) {
  const pairQuery = buildPairQuery(pair)
  const { addToast } = useToast()
  const [localStarting, setLocalStarting] = useState(false)
  const {
    status, config, loading, fillsLoading, chartLoading, presetsLoading, error, stale, retry, fillsUnavailable, liveFills, fillAggregates, presets, presetsError, retryPresets, isRunning, prevPrice,
    priceHistory, atrHistory, regimeHistory, unreachable, fetchStatus, fetchConfig, fetchFills,
  } = useRegimeDashboardData(exchange, pair, pairQuery)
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
  // Clicking a body filters Open Orders to its take-profit; clicking it again clears the filter.
  const selectCelestialBody = useCallback((body) => {
    if (!body?.tpOrderId) return
    setOpenSearchId(current => (current === body.tpOrderId ? '' : body.tpOrderId))
  }, [])
  const closeCancelLadder = useCallback(() => setCancelLadderConfirm(false), [setCancelLadderConfirm])
  const closeCollapseAll = useCallback(() => setCollapseAllConfirm(false), [setCollapseAllConfirm])
  const closeDrawdownResume = useCallback(() => setDrawdownResumeConfirm(false), [setDrawdownResumeConfirm])
  const closeRollUp = useCallback(() => setRollUpConfirm(null), [setRollUpConfirm])
  const closeSplitTp = useCallback(() => setSplitTp(null), [setSplitTp])
  const closeConvertConfirm = useCallback(() => setShowConvertConfirm(false), [setShowConvertConfirm])
  const handleFallbackStart = useCallback(async () => {
    if (localStarting) return
    setLocalStarting(true)
    try {
      const result = await apiPost(`/api/${exchange}/regime/start${pairQuery}`, undefined, { allowEmpty: true })
      if (result.ok) {
        await fetchStatus()
      } else {
        addToast({ type: 'error', title: 'Failed to start regime engine', message: describeMutationFailure(result) })
      }
    } finally {
      setLocalStarting(false)
    }
  }, [localStarting, exchange, pairQuery, fetchStatus, addToast])

  const hasStatus = Boolean(status)
  const statusSilent = Boolean(status?.statusSilent)
  const marketStale = Boolean(market.stale)
  const hasPriceOrPosition = Boolean(market.lastPrice > 0 || position.totalAsset > 0)

  if (loading) {
    return (
      <>
        <StoppedBanner
          hasStatus={hasStatus}
          statusSilent={statusSilent}
          marketStale={marketStale}
          unreachable={unreachable}
        />
        <div className="flex items-center justify-center h-64">
          <LoadingState message="Loading regime engine status..." />
        </div>
      </>
    )
  }

  const asset = getBaseCurrency(config?.productId || pair)
  const quoteCurrency = getQuoteCurrency(config?.productId || pair)
  const priceDecimals = getPriceDecimals(market.lastPrice)

  return (
    <FundReturnsContext.Provider value={fundReturns}>
    <div className="space-y-6">
      {/* Error display */}
      {error && (
        <RetryBanner
          className=""
          message={<>{error}. {stale && 'Showing last good data (stale). '}</>}
          onRetry={retry}
          size="inline"
          buttonVariant="link"
        />
      )}

      <StoppedBanner
        hasStatus={hasStatus}
        isRunning={Boolean(isRunning)}
        statusSilent={statusSilent}
        marketStale={marketStale}
        hasPriceOrPosition={hasPriceOrPosition}
        unreachable={unreachable}
        showStopped
      />

      {/* API-key-denied banner: the exchange rejected the key (commonly the
          server IP is not on the key's allowlist). New orders are halted until
          access is restored; live orders are left untouched. */}
      <AuthDeniedBanner health={health} handleResumeFromAuthDenied={handleResumeFromAuthDenied} resumingAuth={resumingAuth} />

      {/* Buys-paused banner: cycle buy-limit reached, new entries paused */}
      <BuysPausedBanner buysPaused={buysPaused} cycleBuys={position.cycleBuys} maxCycleBuys={config?.maxCycleBuys} isRunning={isRunning} isDrainingOrClosed={isDrainingOrClosed} onResetCycle={handleResetCycle} resettingCycle={resettingCycle} />

      <PositionCoverageBanner coverage={status?.positionCoverage} fillDrift={status?.fillDrift} asset={asset} exchange={exchange} pair={pair} />

      {/* Convert DCA whenever the stopped fund still holds Simple DCA records, whatever its position */}
      <PanelErrorBoundary title="Convert DCA">
        <LegacyDcaPanel isRunning={isRunning} dcaState={dcaState} dcaStateError={dcaStateError} retryDcaState={retryDcaState} handlePreviewConvert={handlePreviewConvert} />
      </PanelErrorBoundary>

      {(status && !error && !isRunning && !market.lastPrice && !position.totalAsset) ? (
        <>
          <EmptyRegimeState
            exchange={exchange}
            pair={pair}
            isDryRun={isDryRun}
            lifecycle={status?.lifecycle?.lifecycle}
            onStart={onStart ?? handleFallbackStart}
            starting={onStart ? starting : localStarting}
          />
          {/* A fund with no price or position still shows the backfilled candle history. */}
          {priceHistory.length > 0 && (
            <PanelErrorBoundary title="Price chart">
              <RegimePriceChart quoteCurrency={quoteCurrency} priceData={priceHistory} regimeData={regimeHistory} anchorPrice={position.anchorPrice} kFactor={config?.kFactor} height={280} />
            </PanelErrorBoundary>
          )}
        </>
      ) : status ? (
        <>
          {/* Live Status Bar */}
          <PanelErrorBoundary title="Live status">
            <LiveStatusBar quoteCurrency={quoteCurrency} asset={asset} market={market} position={position} config={config}
              prevPrice={prevPrice} health={health} regime={regime} celestial={status?.celestial}
              macro={status?.macro} aggressiveness={status?.aggressiveness} entryMode={status?.entryMode} ladder={status?.ladder} autoSwitch={status?.autoSwitch}
              entryBlock={deriveEntryBlock(status, config)} maxIntervalMs={status?.entryGate?.maxIntervalMs} />
          </PanelErrorBoundary>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 lg:gap-6">
          {/* Left Column: Volatility, Risk & Timeline */}
          <div className="space-y-4">
            {/* Volatility Metrics - Compact */}
            <PanelErrorBoundary title="Volatility metrics">
              <VolatilityMetrics market={market} quoteCurrency={quoteCurrency} />
            </PanelErrorBoundary>

            {/* Volatility Chart */}
            <PanelErrorBoundary title="Volatility chart">
              {chartLoading ? <ChartPlaceholder height={200} label="Loading volatility history..." /> : (
                <VolatilityChart
                  quoteCurrency={quoteCurrency}
                  atrData={atrHistory}
                  regimeData={regimeHistory}
                  height={200}
                />
              )}
            </PanelErrorBoundary>

            {/* TP Auto-Management Panel */}
            <PanelErrorBoundary title="TP auto-management">
              <TpOptimizerPanel tpOptimizer={tpOptimizer} />
            </PanelErrorBoundary>

            {/* Size Auto-Management Panel */}
            <PanelErrorBoundary title="Size auto-management">
              <SizeOptimizerPanel sizeOptimizer={sizeOptimizer} quoteCurrency={quoteCurrency} />
            </PanelErrorBoundary>

            {/* Fill Time Stats */}
            <PanelErrorBoundary title="Fill time stats">
              <FillTimeStats fillTimeStats={status?.fillTimeStats} effectiveStaleMs={status?.effectiveStaleMs} pendingEntryStaleMs={status?.pendingEntryStaleMs} orderStaleMs={config?.orderStaleMs} />
            </PanelErrorBoundary>

            {/* Risk Limits */}
            <PanelErrorBoundary title="Risk limits">
              <RiskLimitsPanel quoteCurrency={quoteCurrency} risk={risk} position={riskPosition} config={riskConfig} committedUsdc={status?.ladder?.committedUsdc} asset={asset} setDrawdownResumeConfirm={setDrawdownResumeConfirm} />
            </PanelErrorBoundary>
          </div>

          {/* Middle Column: Celestial System, Position & Cumulative P&L */}
          <div className="space-y-4">
            {/* 3D Celestial Visualization */}
            {status?.celestial && (
              <PanelErrorBoundary title="Celestial visualization">
                <Suspense fallback={<LoadingState as={Card} message="Loading celestial system..." className="text-xs" />}>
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

            {/* Position */}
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
          </div>

          {/* Right Column: Regime, Price Chart & Configuration */}
          <div className="space-y-4">
            {/* Macro Regime Panel */}
            <PanelErrorBoundary title="Macro regime">
              <MacroRegimePanel config={macroConfig} macro={status?.macro} quoteCurrency={quoteCurrency} />
            </PanelErrorBoundary>

            {status && (
              <PanelErrorBoundary title="Recommended aggressiveness">
                <LongTermBiasPanel
                  bias={status.macro?.longTermBias}
                  aggressiveness={status.aggressiveness}
                  isRunning={isRunning}
                  config={config}
                  presets={presets}
                  exchange={exchange}
                  pairQuery={pairQuery}
                  onConfigUpdate={fetchConfig}
                  addToast={addToast}
                />
              </PanelErrorBoundary>
            )}

            {/* Regime Timeline */}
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
              />}
            </PanelErrorBoundary>

            {/* Configuration Summary */}
            <PanelErrorBoundary title="Configuration summary">
              <ConfigurationSummary config={config} quoteCurrency={quoteCurrency} exchange={exchange} pairQuery={pairQuery} fetchConfig={fetchConfig} presets={presets} presetsLoading={presetsLoading} presetsError={presetsError} retryPresets={retryPresets} addToast={addToast} />
            </PanelErrorBoundary>
          </div>
        </div>

        {/* Orders Section - Stacked vertically */}
        <div className="space-y-4">
          {/* Open Orders */}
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
                  <input
                    aria-label="Filter open orders by ID"
                    type="text"
                    value={openSearchId}
                    onChange={e => setOpenSearchId(e.target.value)}
                    placeholder="Filter by ID…"
                    className={`${inputClassName('compact')} w-36`}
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
            <OpenOrdersTable
              quoteCurrency={quoteCurrency}
              fillsLoading={fillsLoading}
              pendingOrdersList={pendingOrdersList}
              liveFills={fillAggregates?.openFillsTruncated ? EMPTY_FILLS : fillAggregates?.openFills || liveFills}
              openFillsTruncated={fillAggregates?.openFillsTruncated}
              dryRunFilled={dryRunState?.filledOrders}
              isDryRun={isDryRun}
              celestialBodies={status?.celestial?.bodies || EMPTY_BODIES}
              asset={asset}
              isRunning={isRunning}
              openSearchId={openSearchId}
              setTpEditModal={setTpEditModal}
              setRollUpConfirm={setRollUpConfirm}
              setSplitTp={setSplitTp}
            />
          </Card>

          <PanelErrorBoundary title="Placement intents">
            <PlacementIntentsPanel quoteCurrency={quoteCurrency} placementIntents={placementIntents} asset={asset} exchange={exchange} pairQuery={pairQuery} addToast={addToast} fetchStatus={fetchStatus} fetchFills={fetchFills} />
          </PanelErrorBoundary>

          {!isDryRun && (
            <details className="rounded-lg border border-gray-700 bg-gray-800">
              <summary className="min-h-11 cursor-pointer px-4 py-3 text-sm font-semibold">Maintenance</summary>
              <div className="px-4 pb-4">
                <FillRecalculation quoteCurrency={quoteCurrency} asset={asset} exchange={exchange} pairQuery={pairQuery}
                  fetchStatus={fetchStatus} fetchFills={fetchFills} addToast={addToast} />
              </div>
            </details>
          )}

        </div>
        </>
      ) : null}

      <PanelErrorBoundary title="Filled orders">
        <FilledOrdersSection
          quoteCurrency={quoteCurrency}
          fillsLoading={fillsLoading}
          fillsUnavailable={fillsUnavailable}
          retry={retry}
          liveFills={liveFills}
          fillAggregates={fillAggregates}
          isDryRun={isDryRun}
          dryRunFilled={dryRunState?.filledOrders}
          pendingOrdersList={pendingOrdersList}
          asset={asset}
        />
      </PanelErrorBoundary>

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
    </FundReturnsContext.Provider>
  )
}

export default RegimeDashboard
