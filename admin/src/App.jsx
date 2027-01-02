import LoadingState from './components/ui/LoadingState'
import { Component, Fragment, useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef, Suspense } from 'react'
import { Routes, Route, Link, Navigate } from './lib/router'
import { useLocation, useNavigate, useRouter, scrollToRouteTarget, waitForRouteHashTarget } from './lib/routerContext'
import { matchPath } from './lib/routeMatching'
import { getRealtimeClient } from './lib/realtime'
import AppHeader from './components/shell/AppHeader'
import FundSubNav from './components/shell/FundSubNav'
import FundLifecycleDialogs from './components/shell/FundLifecycleDialogs'
import RealtimeOfflineBanner from './components/shell/RealtimeOfflineBanner'
import EngineConnectivityBanner from './components/shell/EngineConnectivityBanner'
import { FundConnectivityContext } from './components/shell/FundConnectivityContext'
import { FundLedgerHealthContext } from './components/shell/FundLedgerHealthContext'
import PositionCoverageBanner from './components/regime/PositionCoverageBanner'
import ReconcileLedgerDrawer from './components/regime/ReconcileLedgerDrawer'
import Button from './components/ui/Button'
import Card from './components/ui/Card'
import PageHeader from './components/ui/PageHeader'
import RetryBanner from './components/ui/RetryBanner'
import TechnicalDetails from './components/ui/TechnicalDetails'
import { TOUCH_TARGET_RESET } from './components/ui/touchTarget'
import { formatExchangeName } from './components/exchangeStyles'
import { isChunkLoadError, reloadPage, resetFailedLazyChunks } from './lib/lazyRetry'

import {
  routePaths, ConfigEditor, TransactionsRegime,
  Overview, ExchangeKeysPage, KeysConfig, NotificationsConfig, AggressivenessPresets,
  BackupRestore, RegimeDashboard, Systems, AIProviders, LogViewer, GatewayAccess, UpDownDashboard,
  SentinelDashboard, ArbitrageDashboard,
} from './routeChunks'
import { buildExchangeKeysPath, RESUME_ADD_FUND } from './utils/setupReturn.mjs'
import { clearAddFundDraft, consumeAddFundDraft } from './utils/addFundDraft.mjs'
import { AGGRESSIVENESS_LEVEL_META } from './components/regime/aggressiveness'
import AlertBanner from './components/sentinel/AlertBanner'
import SentinelProvider from './components/sentinel/SentinelProvider'
import LegacyDcaBanner from './components/LegacyDcaBanner'
import { ToastProvider } from './components/ui/Toast'
import { BannerStackProvider, BannerStackSlot } from './components/ui/BannerStack'
import { useRegisterBanners } from './components/ui/bannerStackStore'
import { BANNER_PRIORITY } from './utils/bannerPriority.mjs'
import { useToast } from './components/useToast'
import { tradeEventToToast, TOAST_TRADE_EVENT_TYPES, isBackgroundSystemWarning } from './utils/tradeEventToToast.mjs'
import { formatOperatorErrorText, formatRegimeHealthToast } from './utils/formatOperatorError.mjs'
import { useTradeEvents } from './hooks/useTradeEvents'
import useFundController from './hooks/useFundController'
import useFundLedgerHealth from './hooks/useFundLedgerHealth'

const fundPageTitles = [
  [routePaths.fund, 'Fund Dashboard'],
  [routePaths.transactions, 'Transactions'],
  [routePaths.config, 'Configuration'],
  [routePaths.keys, 'API Keys'],
  [routePaths.logs, 'Engine Logs'],
]

function UpDownAnalysisRedirect() {
  const { search } = useLocation()
  const incoming = new URLSearchParams(search)
  const next = new URLSearchParams({ tab: 'analysis' })
  const range = incoming.get('range')
  if (range && range !== '7d') next.set('range', range)
  return <Navigate to={`${routePaths.updown}?${next.toString()}`} replace />
}

const globalRoutes = [
  { path: routePaths.overview, render: props => <Overview {...props} /> },
  { path: routePaths.globalKeys, render: props => <ExchangeKeysPage funds={props.funds} onSave={props.refreshFunds} /> },
  { path: routePaths.globalKeysExchange, render: props => <ExchangeKeysPage funds={props.funds} onSave={props.refreshFunds} /> },
  { path: routePaths.presets, render: props => <AggressivenessPresets funds={props.funds} fundsLoaded={props.fundsLoaded} fundsError={props.fundsError} refreshFunds={props.refreshFunds} /> },
  { path: routePaths.notifications, Page: NotificationsConfig },
  { path: routePaths.backups, Page: BackupRestore },
  { path: routePaths.systems, Page: Systems },
  { path: routePaths.ai, Page: AIProviders },
  { path: routePaths.updownAnalysis, Page: UpDownAnalysisRedirect },
  { path: routePaths.updown, Page: UpDownDashboard },
  { path: routePaths.sentinel, render: props => <SentinelDashboard funds={props.funds} /> },
  { path: routePaths.arbitrage, render: props => <ArbitrageDashboard funds={props.funds} /> },
  { path: routePaths.gateway, Page: GatewayAccess },
  { path: routePaths.gatewayLogs, Page: LogViewer, props: { processName: 'critical-mass' }, title: 'Gateway Logs' },
]

class AppErrorBoundary extends Component {
  state = { hasError: false, errorMessage: null, isChunkError: false, resetKey: 0 }

  static getDerivedStateFromError(error) {
    const rawMessage = error instanceof Error ? (error.message || error.name) : String(error)
    const message = formatOperatorErrorText(rawMessage) || 'An unexpected error occurred.'
    return {
      hasError: true,
      errorMessage: message,
      isChunkError: isChunkLoadError(error),
    }
  }

  componentDidCatch(error, errorInfo) {
    console.error(this.props.logPrefix, error, errorInfo)
  }

  componentWillUnmount() {
    if (this.state.hasError && this.state.isChunkError) {
      resetFailedLazyChunks()
    }
  }

  handleRetry = () => {
    resetFailedLazyChunks()
    this.setState((prev) => ({
      hasError: false,
      errorMessage: null,
      isChunkError: false,
      resetKey: prev.resetKey + 1,
    }))
  }

  render() {
    if (!this.state.hasError) {
      return <Fragment key={this.state.resetKey}>{this.props.children}</Fragment>
    }

    const { className, title, description, hasPageHeader = false } = this.props

    if (this.state.isChunkError) {
      const HeadingTag = hasPageHeader ? 'h2' : 'h1'
      return (
        <div className="min-h-[24rem] flex items-center justify-center px-4 py-12">
          <Card
            as="section"
            role="alert"
            padding="p-0"
            border="border-red-900/60"
            className="w-full max-w-[560px] rounded-xl shadow-2xl shadow-black/60 overflow-hidden text-left"
          >
            <div className="px-6 pt-6 pb-6 bg-linear-to-b from-red-950/35 via-red-950/10 to-transparent">
              <div className="flex items-start gap-3.5">
                <div className="shrink-0 mt-0.5">
                  <svg
                    aria-hidden="true"
                    className="w-6 h-6 text-red-400"
                    fill="none"
                    stroke="currentColor"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth="2"
                    viewBox="0 0 24 24"
                  >
                    <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
                    <line x1="12" x2="12" y1="9" y2="13" />
                    <line x1="12" x2="12.01" y1="17" y2="17" />
                  </svg>
                </div>
                <div className="flex-1 min-w-0">
                  <HeadingTag className="text-lg font-semibold text-white tracking-tight">
                    Page module could not be loaded
                  </HeadingTag>
                  <p className="mt-2 text-sm text-gray-300 leading-relaxed">
                    A network drop or recent app update prevented this view from loading. Try fetching the module again or reload to get the latest version.
                  </p>
                  <div className="mt-5 flex flex-wrap items-center gap-3">
                    <Button variant="primary" size="md" onClick={() => reloadPage()}>
                      Reload page
                    </Button>
                    <Button
                      variant="secondary"
                      size="md"
                      className="border border-gray-600/80"
                      onClick={this.handleRetry}
                    >
                      Try again
                    </Button>
                  </div>
                </div>
              </div>
            </div>
            <TechnicalDetails
              detail={this.state.errorMessage}
              tone="neutral"
              className="px-6 py-3.5 bg-gray-900/50"
              resetKey={`${this.state.resetKey}\0${this.state.errorMessage}`}
            />
          </Card>
        </div>
      )
    }

    return (
      <div className={className} role="alert">
        {!hasPageHeader && <PageHeader title={title} />}
        {description && <p className="text-sm text-gray-300 max-w-md">{description}</p>}
        <RetryBanner
          variant="page"
          role="none"
          message={hasPageHeader ? title : undefined}
          onRetry={this.handleRetry}
          retryLabel="Try again"
          size="md"
          actions={
            <Button variant="secondary" size="md" onClick={() => reloadPage()}>
              Reload page
            </Button>
          }
        />
      </div>
    )
  }
}

function RouteLoadingFallback({ hasPageHeader = false }) {
  if (hasPageHeader) return <LoadingState className="flex items-center justify-center h-64" />
  return (
    <div className="flex items-center justify-center h-64" role="status" aria-live="polite">
      <PageHeader title="Loading..." announce={false} />
    </div>
  )
}

// Component that listens to trade events and shows toasts.
// Routine first-retry background system warnings (fund-state snapshots and
// scheduled backups) toast as auto-dismissing warnings on fund routes and
// update a non-blocking header warning on unrelated global routes. Repeated or
// capped escalations (failures > 1) and generic [system] errors remain
// persistent error toasts across all routes.
function TradeEventListener({ isFundRoute, onBackgroundWarning }) {
  const { addToast } = useToast()
  // Toast each event as it arrives; state-based delivery would collapse bursts.
  // Skips info-level events (price checks, balance checks) by design.
  const onEvent = useCallback((event) => {
    if (!TOAST_TRADE_EVENT_TYPES.has(event.type)) return
    const toast = tradeEventToToast(event)
    if (isBackgroundSystemWarning(event)) {
      if (isFundRoute) addToast(toast)
      else onBackgroundWarning?.(toast.message || toast.title)
      return
    }
    addToast(toast)
  }, [addToast, isFundRoute, onBackgroundWarning])
  useTradeEvents(onEvent)

  return null
}

const EMPTY_BANNERS = []

function EngineConnectivityRegistrar({
  active,
  exchange,
  pair,
  error,
  statusSilent,
  hasStatus,
  marketStale,
  onRetry,
  retrying,
}) {
  const items = useMemo(() => (active ? [{
    id: 'engine-connectivity',
    priority: BANNER_PRIORITY.ENGINE_CONNECTIVITY,
    label: 'Engine offline',
    element: (
      <EngineConnectivityBanner
        key={`${exchange}:${pair}`}
        exchange={exchange}
        pair={pair}
        error={error}
        statusSilent={statusSilent}
        hasStatus={hasStatus}
        marketStale={marketStale}
        onRetry={onRetry}
        retrying={retrying}
        className=""
      />
    ),
  }] : EMPTY_BANNERS), [active, exchange, pair, error, statusSilent, hasStatus, marketStale, onRetry, retrying])
  useRegisterBanners('engine-connectivity', items)
  return null
}

function LedgerHealthBannerRegistrar({
  active,
  coverage,
  fillDrift,
  manualTradesAttentionCount,
  asset,
  exchange,
  pair,
  onReconcile,
}) {
  const items = useMemo(() => (active ? [{
    id: 'position-coverage',
    priority: BANNER_PRIORITY.POSITION_COVERAGE,
    label: 'Ledger attention',
    element: (
      <PositionCoverageBanner
        key={`${exchange}:${pair}`}
        coverage={coverage}
        fillDrift={fillDrift}
        manualTradesAttentionCount={manualTradesAttentionCount}
        asset={asset}
        exchange={exchange}
        pair={pair}
        onReconcile={onReconcile}
      />
    ),
  }] : EMPTY_BANNERS), [active, coverage, fillDrift, manualTradesAttentionCount, asset, exchange, pair, onReconcile])
  useRegisterBanners('ledger-health', items)
  return null
}

function RegimeHealthListener() {
  const { addToast } = useToast()

  useEffect(() => {
    const socket = getRealtimeClient()
    const handleHealthChange = (payload) => {
      if (!payload) return
      const { exchange, pair, mode, reason, denialScope } = payload
      const toast = formatRegimeHealthToast(mode, { denialScope })
      if (!toast || !exchange || !pair) return
      const formattedReason = reason ? formatOperatorErrorText(reason, { exchange }) : undefined
      addToast({ type: toast.type, title: `[${exchange}/${pair}] ${toast.title}`, message: formattedReason })
    }

    socket.on('regime:health', handleHealthChange)
    return () => socket.off('regime:health', handleHealthChange)
  }, [addToast])

  return null
}

function AppContent() {
  const location = useLocation()
  const navigate = useNavigate()
  const { addToast } = useToast()
  const {
    urlExchange, urlPair, isFundRoute, currentExchange, currentPair, productId,
    exchanges, exchangesLoaded, fundsUnavailable, exchangesError, awaitingFundList, fundMissing,
    pollRegime,
    regimeRunning, regimeDryRun, regimeLifecycle, statusError, wsConnected,
    unreachable, statusSilent, hasStatus, marketStale, positionCoverage, fillDrift, startState,
    tabs, isActiveTab, buildPath,
    fetchExchanges, retryExchanges, fetchRegimeStatus, handleExchangeChange,
    fundActions,
  } = useFundController({
    location, navigate, addToast,
    isGlobalRoute: globalRoutes.some(({ path }) => matchPath(path, location.pathname)),
  })

  const fundTitle = isFundRoute && fundPageTitles.find(([path]) =>
    matchPath(path, location.pathname),
  )?.[1]
  const fundDocumentTitle = fundTitle && currentExchange && currentPair
    ? `${fundTitle} - ${currentExchange}/${currentPair}`
    : fundTitle

  const wantsReconcile = useMemo(
    () => Boolean(location.search && new URLSearchParams(location.search).get('reconcile') === '1'),
    [location.search],
  )
  const consumeReconcileQuery = useCallback(() => {
    if (!location.search) return
    const params = new URLSearchParams(location.search)
    if (params.get('reconcile') !== '1') return
    params.delete('reconcile')
    const nextSearch = params.toString()
    const nextUrl = `${location.pathname}${nextSearch ? `?${nextSearch}` : ''}${location.hash}`
    navigate(nextUrl, { replace: true, skipBlocker: true })
  }, [location.pathname, location.search, location.hash, navigate])

  const ledgerHealth = useFundLedgerHealth({
    enabled: pollRegime,
    exchange: currentExchange,
    pair: currentPair,
    productId,
    isDryRun: regimeDryRun,
    unreachable,
    hasStatus,
    positionCoverage,
    fillDrift,
    fetchRegimeStatus,
    autoOpenReconcile: wantsReconcile,
    onAutoOpenReconcileConsumed: consumeReconcileQuery,
  })

  const [addFundDialogOpen, setAddFundDialogOpen] = useState(false)
  const [restoredAddFundDraft, setRestoredAddFundDraft] = useState(null)
  const openAddFund = () => {
    clearAddFundDraft()
    setRestoredAddFundDraft(null)
    setAddFundDialogOpen(true)
  }
  const closeAddFund = useCallback(() => {
    setAddFundDialogOpen(false)
    setRestoredAddFundDraft(null)
  }, [])
  useEffect(() => {
    if (!location.search) return
    const params = new URLSearchParams(location.search)
    if (params.get('resume') !== RESUME_ADD_FUND || params.has('returnTo')) return
    params.delete('resume')
    const nextSearch = params.toString()
    const nextUrl = `${location.pathname}${nextSearch ? `?${nextSearch}` : ''}${location.hash}`
    navigate(nextUrl, { replace: true, skipBlocker: true })
    const validExchanges = Array.from(new Set([
      'coinbase',
      'gemini',
      'cryptocom',
      ...(exchanges || []).map((fund) => fund.name).filter(Boolean),
    ]))
    const draft = consumeAddFundDraft({
      expectedReturnTo: location.pathname,
      validExchanges,
      validPresets: Object.keys(AGGRESSIVENESS_LEVEL_META),
    })
    if (!draft) return
    setRestoredAddFundDraft(draft)
    setAddFundDialogOpen(true)
  }, [location.pathname, location.search, location.hash, navigate, exchanges])
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)
  const [backgroundWarning, setBackgroundWarning] = useState(null)
  const dismissBackgroundWarning = useCallback(() => setBackgroundWarning(null), [])
  const mainContentRef = useRef(null)
  const mobileDestinationRef = useRef(null)
  const previousLocationRef = useRef(location)
  const pendingFocusRef = useRef(false)
  const pendingScrollRef = useRef(null)
  const pendingHashCancelRef = useRef(null)
  const cancelPendingHash = useCallback(() => {
    pendingHashCancelRef.current?.()
    pendingHashCancelRef.current = null
  }, [])
  const { registerScrollCoordinator } = useRouter('AppContent')
  useLayoutEffect(() => registerScrollCoordinator?.(), [registerScrollCoordinator])
  useEffect(() => cancelPendingHash, [cancelPendingHash])
  const retryHandlersRef = useRef(new Set())
  const registerRetry = useCallback((handler) => {
    retryHandlersRef.current.add(handler)
    return () => { retryHandlersRef.current.delete(handler) }
  }, [])
  const shellBannerActive = Boolean(pollRegime && (unreachable || statusError))
  const connectivityValue = useMemo(
    () => ({ shellBannerActive, statusError, registerRetry }),
    [shellBannerActive, statusError, registerRetry],
  )
  const [retryingConnection, setRetryingConnection] = useState(false)
  const retryingConnectionRef = useRef(false)
  const handleRetryConnection = useCallback(async () => {
    if (retryingConnectionRef.current) return
    retryingConnectionRef.current = true
    setRetryingConnection(true)
    try {
      const tasks = [fetchRegimeStatus({ replace: true })]
      for (const handler of retryHandlersRef.current) tasks.push(handler())
      await Promise.allSettled(tasks)
    } finally {
      retryingConnectionRef.current = false
      setRetryingConnection(false)
    }
  }, [fetchRegimeStatus])

  const canStartFund = !fundsUnavailable && !unreachable && !statusError && regimeRunning === false && regimeLifecycle !== 'closed'
  const handleMobileSection = (to) => {
    mobileDestinationRef.current = to
    setMobileMenuOpen(false)
  }

  useLayoutEffect(() => {
    const prev = previousLocationRef.current
    const pathnameChanged = location.pathname !== prev.pathname
    const hashChanged = location.hash !== prev.hash
    previousLocationRef.current = location

    if (pathnameChanged || hashChanged) {
      cancelPendingHash()
    }

    if (pathnameChanged) {
      pendingFocusRef.current = true
      pendingScrollRef.current = 'pathname'
    } else if (hashChanged) {
      if (location.hash && pendingScrollRef.current !== 'pathname') {
        pendingScrollRef.current = 'hash'
      } else if (!location.hash && pendingScrollRef.current === 'hash') {
        pendingScrollRef.current = null
      }
    }

    if (mobileMenuOpen) return

    const pendingScroll = pendingScrollRef.current
    if (pendingScroll) {
      pendingScrollRef.current = null
      const scrolled = scrollToRouteTarget(location.hash, { resetToTop: pendingScroll === 'pathname' })
      if (!scrolled && location.hash.length > 1) {
        pendingHashCancelRef.current = waitForRouteHashTarget(location.hash, { root: mainContentRef.current })
      }
    }

    let shouldFocus = pendingFocusRef.current
    if (mobileDestinationRef.current !== null) {
      const destination = mobileDestinationRef.current
      mobileDestinationRef.current = null
      if (destination === location.pathname + location.search + location.hash) {
        shouldFocus = true
      }
    }

    if (shouldFocus) {
      pendingFocusRef.current = false
      // The destination's content or Suspense loading region has committed.
      // Focus the persistent landmark once; lazy completion and polls must
      // leave the operator's subsequent focus choices alone. Use preventScroll
      // after explicit scroll positioning so focus never overrides hash or top alignment.
      mainContentRef.current?.focus({ preventScroll: true })
    }
  }, [location, mobileMenuOpen, cancelPendingHash])
  return (
    <BannerStackProvider>
      <div className="min-h-dvh">
        <TradeEventListener isFundRoute={isFundRoute} onBackgroundWarning={setBackgroundWarning} />
        <a
          href="#main-content"
          className="sr-only focus:not-sr-only focus:absolute focus:z-50 focus:top-2 focus:left-2 focus:px-4 focus:py-2 focus:rounded-sm focus:bg-blue-600 focus:text-white"
        >
          Skip to main content
        </a>
        <AppHeader
          mobileMenuOpen={mobileMenuOpen}
          onToggleMobileMenu={() => setMobileMenuOpen(!mobileMenuOpen)}
          onMobileSection={handleMobileSection}
          backgroundWarning={!isFundRoute ? backgroundWarning : null}
          onDismissBackgroundWarning={dismissBackgroundWarning}
        />

        {/* Fund sub-nav (fund routes only; global pages have no fund controls) */}
        {isFundRoute && (
          <FundSubNav
            tabs={tabs}
            buildPath={buildPath}
            isActiveTab={isActiveTab}
            fundsUnavailable={fundsUnavailable}
            exchangesError={exchangesError}
            retryExchanges={retryExchanges}
            currentExchange={currentExchange}
            currentPair={currentPair}
            exchanges={exchanges}
            onExchangeChange={handleExchangeChange}
            onAddFund={openAddFund}
            regimeRunning={regimeRunning}
            regimeDryRun={regimeDryRun}
            regimeLifecycle={regimeLifecycle}
            regimeStartState={startState}
            wsConnected={wsConnected}
            fundActions={fundActions}
            showReconcile={ledgerHealth.reconcileAvailable}
            reconcileAttentionCount={ledgerHealth.attentionCount}
            manualTradesNeedAttention={ledgerHealth.manualTradesNeedAttention}
            onOpenReconcile={ledgerHealth.openReconcileDrawer}
          />
        )}

        {/* Shell banner registrars (coordinated into the shared top BannerStack) */}
        <RealtimeOfflineBanner wsConnected={wsConnected} />

        <SentinelProvider isSentinelRoute={Boolean(matchPath(routePaths.sentinel, location.pathname))}>
        {/* Global Alert Banner */}
        <AlertBanner funds={exchanges} />

        {/* Funds that still hold unconverted Simple DCA records */}
        <LegacyDcaBanner />

        <EngineConnectivityRegistrar
          active={shellBannerActive}
          exchange={currentExchange}
          pair={currentPair}
          error={statusError}
          statusSilent={statusSilent}
          hasStatus={hasStatus}
          marketStale={marketStale}
          onRetry={handleRetryConnection}
          retrying={retryingConnection}
        />

        <LedgerHealthBannerRegistrar
          active={ledgerHealth.reconcileAvailable && ledgerHealth.hasLedgerAttention}
          coverage={ledgerHealth.hasLedgerGap ? positionCoverage : null}
          fillDrift={ledgerHealth.ownMissingOrders > 0 || ledgerHealth.hasLedgerGap ? fillDrift : null}
          manualTradesAttentionCount={ledgerHealth.manualTradesAttentionCount}
          asset={ledgerHealth.asset}
          exchange={currentExchange}
          pair={currentPair}
          onReconcile={ledgerHealth.openReconcileDrawer}
        />

        <FundLifecycleDialogs
          currentExchange={currentExchange}
          currentPair={currentPair}
          exchanges={exchanges}
          navigate={navigate}
          addToast={addToast}
          fetchExchanges={fetchExchanges}
          addFundDialogOpen={addFundDialogOpen}
          onCloseAddFund={closeAddFund}
          initialAddFundDraft={restoredAddFundDraft}
          fundActions={fundActions}
        />

        {/* Main Content */}
        <main ref={mainContentRef} id="main-content" tabIndex={-1} className="max-w-[95%] xl:max-w-[1400px] 2xl:max-w-[1800px] 3xl:max-w-[2000px] mx-auto px-4 2xl:px-6 py-6 focus:outline-hidden">
          {fundTitle && <PageHeader title={fundTitle} documentTitle={fundDocumentTitle} className="mb-4" />}
          <BannerStackSlot />
          <FundConnectivityContext value={connectivityValue}>
          <FundLedgerHealthContext value={ledgerHealth.contextValue}>
          {awaitingFundList ? (
            <RouteLoadingFallback hasPageHeader={Boolean(fundTitle)} />
          ) : fundMissing ? (
            <>
              {!fundTitle && <PageHeader title="Fund unavailable" className="mb-4" />}
              <RetryBanner
                variant="inline"
                message={<>No configured fund matches <span className="font-mono text-yellow-400">{urlExchange}/{urlPair}</span>.</>}
                onRetry={retryExchanges}
                retryLabel="Reload fund list"
                actions={<Link to="/" className="text-blue-400 hover:text-blue-300 underline">Back to Overview</Link>}
              />
            </>
          ) : isFundRoute && fundsUnavailable ? (
            <>
              {!fundTitle && <PageHeader title="Fund unavailable" className="mb-4" />}
              <RetryBanner
                message={exchangesError || 'The fund list is temporarily unavailable.'}
                onRetry={retryExchanges}
                retryLabel="Retry fund list"
                actions={<Link to="/" className="text-blue-300 hover:text-blue-200 underline text-sm">Back to Overview</Link>}
              />
            </>
          ) : (
            <AppErrorBoundary
              key={location.pathname}
              hasPageHeader={Boolean(fundTitle)}
              logPrefix="[RouteErrorBoundary] Route failed:"
              className="flex h-64 flex-col items-center justify-center gap-3 text-center"
              title="This page could not be loaded."
            >
              <Suspense fallback={<RouteLoadingFallback hasPageHeader={Boolean(fundTitle)} />}>
                <Routes>
                  {globalRoutes.map(({ path, Page, props, render, title }) => (
                    <Route key={path} path={path} element={Page ? (
                      <>
                        {title && <PageHeader title={title} className="mb-4" />}
                        <Page {...props} />
                      </>
                    ) : render({
                      onAddFund: openAddFund,
                      funds: exchanges,
                      fundsLoaded: exchangesLoaded,
                      fundsError: exchangesError,
                      refreshFunds: fetchExchanges,
                    })} />
                  ))}

                  {/* Pair-based routes. The `key` includes both exchange and pair
                      so React unmounts and remounts the dashboard whenever the
                      user navigates to a different fund — this guarantees fresh
                      state and re-fetched data instead of stale data from the
                      previous fund. */}
                  {isFundRoute && (<>
                    <Route path={routePaths.fund} element={
                      <RegimeDashboard
                        key={`${currentExchange}-${currentPair}`}
                        exchange={currentExchange}
                        pair={currentPair}
                        onStart={canStartFund ? fundActions.start : undefined}
                        starting={fundActions.pendingAction === 'start' || fundActions.pendingAction === 'stop'}
                      />
                    } />
                    <Route path={routePaths.transactions} element={
                      <TransactionsRegime productId={productId} key={`${currentExchange}-${currentPair}`} exchange={currentExchange} pair={currentPair} />
                    } />
                    {/* The Charts and Cost Basis tabs are gone; old bookmarks land on the dashboard. */}
                    <Route path={routePaths.charts} element={<Navigate to={buildPath('')} replace />} />
                    <Route path={routePaths.costBasis} element={<Navigate to={buildPath('')} replace />} />
                    <Route path={routePaths.config} element={<ConfigEditor key={`${currentExchange}-${currentPair}`} onSave={() => { fetchExchanges(); fetchRegimeStatus({ replace: true }) }} exchange={currentExchange} pair={currentPair} engineRunning={regimeRunning} engineStarting={fundActions.pendingAction === 'start'} />} />

                    {/* Exchange API Keys rendered inline within the fund workspace */}
                    <Route path={routePaths.keys} element={
                      <>
                        <section
                          aria-label="Exchange API key scope"
                          className="bg-gray-800/80 border border-gray-700 rounded-lg px-4 py-2.5 mb-4 flex flex-wrap items-center justify-between gap-2 text-xs"
                        >
                          <p className="text-gray-300">
                            Shared across {formatExchangeName(currentExchange)} funds — changes apply to {currentPair} and any other {formatExchangeName(currentExchange)} fund.
                          </p>
                          <Link
                            to={buildExchangeKeysPath(currentExchange)}
                            className={`shrink-0 min-h-11 ${TOUCH_TARGET_RESET} inline-flex items-center text-gray-300 hover:text-white transition-colors whitespace-nowrap`}
                          >
                            Manage all exchanges →
                          </Link>
                        </section>
                        <KeysConfig
                          key={currentExchange}
                          exchange={currentExchange}
                          funds={exchanges.filter(fund => fund.name === currentExchange)}
                          onSave={fetchExchanges}
                          onDelete={fetchExchanges}
                        />
                      </>
                    } />

                    {/* Logs - per exchange engine */}
                    <Route path={routePaths.logs} element={<LogViewer key={currentExchange} processName={`critical-mass-${currentExchange}`} exchange={currentExchange} pair={currentPair} />} />

                  </>)}

                  {urlExchange && !urlPair && (
                    <Route path="/:exchange" element={
                      fundsUnavailable ? (
                        <>
                          <PageHeader title="Funds" className="mb-4" />
                          <RetryBanner message={exchangesError} onRetry={retryExchanges} retryLabel="Retry fund list" />
                        </>
                      ) : !exchangesLoaded ? (
                        <RouteLoadingFallback />
                      ) : (
                        <Navigate to={currentPair ? `/${currentExchange}/${currentPair}` : routePaths.overview} replace />
                      )
                    } />
                  )}
                  <Route path="*" element={<Navigate to={routePaths.overview} replace />} />
                </Routes>
              </Suspense>
            </AppErrorBoundary>
          )}
          </FundLedgerHealthContext>
          </FundConnectivityContext>
        </main>
        <ReconcileLedgerDrawer
          open={ledgerHealth.reconcileOpen}
          onClose={ledgerHealth.closeReconcileDrawer}
          exchange={currentExchange}
          pair={currentPair || productId}
          asset={ledgerHealth.asset}
          quoteCurrency={ledgerHealth.quoteCurrency}
          isDryRun={Boolean(regimeDryRun)}
          engineUnavailable={ledgerHealth.engineUnavailable}
          fetchStatus={ledgerHealth.refreshStatus}
          fetchFills={ledgerHealth.refreshFills}
          addToast={addToast}
          onManualTradesChange={ledgerHealth.handleManualTradesChange}
          onManualTradeComplete={ledgerHealth.refreshAfterManualTrade}
        />
        </SentinelProvider>
      </div>
    </BannerStackProvider>
  )
}

function App() {
  return (
    <ToastProvider>
      <AppErrorBoundary
        logPrefix="[ShellErrorBoundary] Application shell failed:"
        className="min-h-dvh flex flex-col items-center justify-center gap-4 p-6 text-center"
        title="Critical Mass hit an unexpected error."
        description="The application shell could not render. Try recovering in place or reload the page."
      >
        <RegimeHealthListener />
        <AppContent />
      </AppErrorBoundary>
    </ToastProvider>
  )
}

export default App
