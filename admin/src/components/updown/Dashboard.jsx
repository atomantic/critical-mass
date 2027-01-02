import RetryBanner from '../ui/RetryBanner'
import LoadingState from '../ui/LoadingState'
import Card from '../ui/Card'
import CollapsibleSection from '../ui/CollapsibleSection'
import PanelErrorBoundary from '../ui/PanelErrorBoundary'
import { formatUsd } from '../../utils/format.mjs'
import Button from '../ui/Button'
import PageHeader from '../ui/PageHeader'
import ServiceStatusBar from '../ui/ServiceStatusBar'
import WorkspaceTabs from '../ui/WorkspaceTabs'
import useServiceAction from '../../hooks/useServiceAction'
import { useQueryTab } from '../../hooks/useQueryTab'
import { memo, Suspense, useState, useEffect, useLayoutEffect, useRef, useMemo, useCallback, useSyncExternalStore } from 'react'
import { Play, Square, Volume2, VolumeX } from '../icons'
import { lazyRetry } from '../../lib/lazyRetry'
import { useUpDownSocket } from '../../hooks/useUpDownSocket'
import { useIndicatorSelector } from '../../hooks/useIndicatorSelector'
import { shareStructure } from '../../utils/structuralShare.mjs'

import PriceChart from './PriceChart'
import SecondChart from './SecondChart'
import ContractSetup from './ContractSetup'
import PositionTracker from './PositionTracker'
import SignalPanel from './SignalPanel'
import SignalBanner from './SignalBanner'
import TimeframeGrid from './TimeframeGrid'
import TradeHistory from './TradeHistory'
import useUpDip from '../../hooks/useUpDip'
import UpDipPanel from './UpDipPanel'
import ScorecardPanel from './ScorecardPanel'
import TimeWarningBanner from './TimeWarningBanner'
import PriceSourceControl from './PriceSourceControl'
import { parseExpiry } from '../../utils/parseExpiry.mjs'
import { isFreshTick } from './position-tracker-math'
import { labelHistoryActions } from '../../constants/signals'
import { PRICE_SOURCE_LABELS } from '../../constants/priceSources'
import { apiPost, describeMutationFailure } from '../../utils/apiClient'
import { formatOperatorErrorText } from '../../utils/formatOperatorError.mjs'
import { useOwnedResource } from '../../hooks/useOwnedResource'
import { useNotify } from '../useToast'

// Subscribe at the display boundary so a price tick never renders the dashboard
// or the independent history and configuration panels.
// One shared 2s clock for every running LiveTick: a single interval that exists
// only while at least one subscriber is mounted.
const CLOCK_MS = 2000
const clockListeners = new Set()
let clockTimer = null
let clockValue = 0
const subscribeClock = (listener) => {
  clockListeners.add(listener)
  if (!clockTimer) {
    // eslint-disable-next-line no-restricted-syntax -- UI-only timer, no network reads: shared stale-price clock
    clockTimer = setInterval(() => {
      clockValue++
      for (const l of clockListeners) l()
    }, CLOCK_MS)
  }
  return () => {
    clockListeners.delete(listener)
    if (!clockListeners.size) {
      clearInterval(clockTimer)
      clockTimer = null
    }
  }
}
const getClock = () => clockValue
const noopSubscribe = () => () => {}

function LiveTick({ subscribe, running, children }) {
  const [tick, setTick] = useState(null)
  useLayoutEffect(() => subscribe?.(setTick), [subscribe])
  useSyncExternalStore(running ? subscribeClock : noopSubscribe, getClock)
  return children(tick)
}

const identitySelector = (raw) => raw
const nullSelector = () => null
const selectTimeframes = (raw) => (raw?.timeframes ? { timeframes: raw.timeframes } : null)
const structuralEqual = (a, b) => shareStructure(a, b) === a

function LiveIndicators({ subscribe, getSnapshot, selector = identitySelector, isEqual = Object.is, children }) {
  const selected = useIndicatorSelector(subscribe, getSnapshot, selector, isEqual)
  return children(selected)
}

function liveMarket(tick, status) {
  // Merge tick data with status for current price
  const now = Date.now()
  const tickFresh = isFreshTick(tick, now)
  const statusPriceFresh = status?.priceFresh === true && isFreshTick({
    price: status.lastPrice,
    timestamp: status.lastTickAt,
  }, now)
  const priceFresh = tickFresh || statusPriceFresh
  const currentPrice = tickFresh ? tick.price : (statusPriceFresh ? status.lastPrice : null)
  // The venue that priced currentPrice, and the other venue's gap to it (other − selected).
  const priceSourceLabel = PRICE_SOURCE_LABELS[tickFresh ? tick.priceSource : status?.priceSource]
  const otherVenue = tickFresh ? tick.overlay : status?.overlay
  const otherVenueGap = currentPrice && isFreshTick({ price: otherVenue?.price, timestamp: otherVenue?.at }, now)
    ? otherVenue.price - currentPrice : null
  // A tick can predate a saved contract or position, even when its price is
  // still fresh. Do not let its old countdown or P&L override the new status.
  const timeRemaining = tickFresh && tick?.contract?.expiry === status?.contract?.expiry
    ? tick?.timeRemaining : null

  return { currentPrice, priceFresh, priceSourceLabel, otherVenue, otherVenueGap, timeRemaining }
}

const MarketStatus = memo(function MarketStatus({ connected, status, subscribe, actions }) {
  const { running, pauseReason } = status
  const sourceHeld = pauseReason === 'source-mismatch' || pauseReason === 'setting-unreadable'
  return (
    <LiveTick subscribe={subscribe} running={running}>
      {tick => {
        const { currentPrice, priceFresh, priceSourceLabel, otherVenue, otherVenueGap } = liveMarket(tick, status)
        const dataLive = connected && running && priceFresh && !sourceHeld
        const dataHealth = !connected ? 'Socket offline' : !running ? 'Engine stopped' : sourceHeld ? 'Paused: price source' : !priceFresh ? 'Price stale' : 'Data live'
        return (
          <div className="flex items-center gap-3 flex-wrap">
            {currentPrice && (
              <span className="text-sm font-mono font-medium text-white">
                {`BTC ${formatUsd(currentPrice)}${priceSourceLabel ? ` · ${priceSourceLabel}` : ''}`}
              </span>
            )}
            {otherVenueGap != null && PRICE_SOURCE_LABELS[otherVenue.source] && (
              <span className="text-xs font-mono text-gray-400" title="The other venue's price minus the selected venue's">
                {`${PRICE_SOURCE_LABELS[otherVenue.source]} ${formatUsd(otherVenueGap, { signed: true })}`}
              </span>
            )}
            <ServiceStatusBar connectionState={dataLive ? 'live' : 'offline'} connectionLabel={dataHealth} actions={actions} />
          </div>
        )
      }}
    </LiveTick>
  )
})

const UPDOWN_TAB_IDS = ['manual', 'analysis', 'signals']
const ScorecardAnalysis = lazyRetry(() => import('./ScorecardAnalysis'))

export default function UpDownDashboard() {
  const { connected, subscribeTicks, subscribeIndicators, getIndicators, signal, clearLive } = useUpDownSocket()
  // After a perp reset, the indicator packet and tick received before it still hold the old perp numbers.
  // Ignore those two objects only: the next packet of either kind is live again. A price source switch
  // clears the live values outright (clearLive in useUpDownSocket).
  const [staleIndicators, setStaleIndicators] = useState(null)
  const [staleTick, setStaleTick] = useState(null)
  const latestTickRef = useRef(null)
  useEffect(() => subscribeTicks?.(tick => { latestTickRef.current = tick }), [subscribeTicks])
  const [activeTab, setActiveTab] = useQueryTab(UPDOWN_TAB_IDS, 'manual')
  const [audioEnabled, setAudioEnabled] = useState(false)
  const notify = useNotify()
  const prevSignalRef = useRef(null)
  const [signalAnnotations, setSignalAnnotations] = useState([])
  const [fillAnnouncement, setFillAnnouncement] = useState(null)

  const markLiveStale = useCallback(() => {
    setStaleIndicators(getIndicators?.() ?? null)
    setStaleTick(latestTickRef.current)
  }, [getIndicators])

  const seededRef = useRef(false)
  const stateSourceRef = useRef(null)
  const { data: status, loading, error: statusError, reload: fetchStatus, invalidate: invalidateStatus } = useOwnedResource('/api/updown/status', {
    events: ['updown:signal', 'updown:scorecard', 'updown:state', 'updown:changed'],
    rooms: ['updown'],
    minIntervalMs: 2000,
    refreshOnFocus: false,
    errorMessage: 'Could not load UpDown status.',
    onData: data => {
      // A new paper history source means the old one was archived: drop the live values
      // it sent. Keyed on the status, so a second or sleeping tab resets too.
      const previousSource = stateSourceRef.current
      if (data?.stateSource) stateSourceRef.current = data.stateSource
      if (previousSource && data?.stateSource && data.stateSource !== previousSource) {
        clearLive?.()
        setSignalAnnotations([])
        seededRef.current = false
      }
      // Seed signal annotations from backend history on first load and after a switch.
      if (seededRef.current || !data?.signalHistory?.length) return
      seededRef.current = true
      const history = labelHistoryActions(data.signalHistory)
        .filter(s => s.filled !== false && ['OPEN', 'CLOSE'].includes(s.action))
        .map(s => ({ timestamp: s.timestamp, type: s.action, score: s.score ?? 0 }))
      setSignalAnnotations(prev => {
        const entries = new Map([...history, ...prev].map(entry => [`${entry.timestamp}:${entry.type}`, entry]))
        return [...entries.values()].sort((a, b) => a.timestamp - b.timestamp).slice(-100)
      })
    },
  })
  const upDip = useUpDip(Boolean(status))
  const reloadUpDip = upDip.load
  const reloadContractData = useCallback(
    () => Promise.allSettled([fetchStatus(), reloadUpDip()]),
    [fetchStatus, reloadUpDip],
  )

  // Track signal changes for chart annotations and fill alerts
  useEffect(() => {
    if (!signal?.type) return
    const eventKey = `${signal.timestamp}:${signal.type}:${signal.action}:${signal.filled}`
    if (eventKey === prevSignalRef.current) return
    prevSignalRef.current = eventKey

    const action = signal.action
    const isFillAction = signal.filled === true && ['OPEN', 'CLOSE'].includes(action)
    const isLegacyDirectional = !action && signal.type !== 'NEUTRAL' && signal.type !== 'NO_TRADE_ZONE'
    if (isFillAction || isLegacyDirectional) {
      setSignalAnnotations(prev => {
        const entry = { timestamp: signal.timestamp ?? Date.now(), type: action || signal.type, score: signal.score ?? 0 }
        if (prev.some(s => s.timestamp === entry.timestamp && s.type === entry.type)) return prev
        return [...prev, entry].slice(-100)
      })
    }

    if (isFillAction) setFillAnnouncement({ eventKey, action })

    // Audio alert for Open / Close
    if (audioEnabled && isFillAction) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext
      if (AudioCtx) {
        try {
          const ctx = new AudioCtx()
          const osc = ctx.createOscillator()
          const gain = ctx.createGain()
          osc.connect(gain)
          gain.connect(ctx.destination)
          osc.frequency.value = action === 'CLOSE' ? 440 : 880
          gain.gain.value = 0.1
          osc.start()
          osc.stop(ctx.currentTime + 0.2)
          osc.onended = () => { ctx.close?.().catch?.(() => {}) }
        } catch {
          // AudioContext may be unavailable or blocked by browser autoplay policy.
        }
      }
    }
  }, [signal, audioEnabled])

  const serviceActionFn = useCallback(async action => {
    // A pre-action status read must not overwrite the post-action state (#508).
    invalidateStatus()
    const failure = `Failed to ${action}`
    try {
      const result = await apiPost(`/api/updown/${action}`)
      if (!result.ok) throw new Error(describeMutationFailure(result, failure))
      await fetchStatus()
    } catch (error) {
      notify('error', formatOperatorErrorText(error?.message) || failure)
    }
  }, [invalidateStatus, fetchStatus, notify])
  const { run: runServiceAction, busy: serviceBusy } = useServiceAction(serviceActionFn)

  const handlePerpReset = useCallback(() => {
    markLiveStale()
    fetchStatus()
  }, [markLiveStale, fetchStatus])

  const isRunning = status?.running || false
  const isManualTab = activeTab === 'manual'
  // A stopped engine still has a contract whose countdown must keep moving.
  const hasFutureExpiry = parseExpiry(status?.contract?.expiry) > Date.now()
  const clockRunning = isRunning || hasFutureExpiry

  const marketActions = useMemo(() => (
    <>
      {/* Start/Stop */}
      {isRunning ? (
        <Button
          onClick={() => runServiceAction('stop')}
          loading={serviceBusy}
          variant="destructive" size="compact" touchTarget="always" className="shrink-0 font-medium gap-1.5"
        >
          <Square size={14} />
          Stop
        </Button>
      ) : (
        <Button
          onClick={() => runServiceAction('start')}
          loading={serviceBusy}
          variant="success" size="compact" touchTarget="always" className="shrink-0 font-medium gap-1.5"
        >
          <Play size={14} />
          Start
        </Button>
      )}
    </>
  ), [isRunning, serviceBusy, runServiceAction])

  // A source switch remounts the charts so they reload history at the new venue.
  const chartSource = Object.hasOwn(PRICE_SOURCE_LABELS, status?.priceSource ?? '') ? status.priceSource : null
  const updownTabs = useMemo(() => [
    { id: 'manual', label: 'Manual Trading' },
    { id: 'analysis', label: 'Analysis' },
    {
      id: 'signals',
      label: 'Experimental Signals',
      badge: { label: 'Unproven', tone: 'warning', ariaLabel: 'Unproven' },
    },
  ], [])

  // Keep this region mounted before status loads. A keyed child also lets
  // consecutive fills with the same action update the announcement.
  const fillLiveRegion = (
    <div aria-live="polite" aria-atomic="true" className="sr-only">
      {fillAnnouncement && <span key={fillAnnouncement.eventKey}>UpDown paper fill: {fillAnnouncement.action}</span>}
    </div>
  )

  if (loading && !status && !statusError && activeTab !== 'analysis') {
    return (
      <div className="space-y-4">
        {fillLiveRegion}
        <PageHeader title="UpDown BTC Perp Longs" />
        <LoadingState message="Loading UpDown dashboard..." className="flex items-center justify-center h-64" />
      </div>
    )
  }

  // Without a status snapshot the engine state, contract and position are
  // unknown: never render them as a stopped engine with empty forms.
  const statusUnavailableCard = loading && !statusError ? (
    <LoadingState message="Loading UpDown dashboard..." className="flex items-center justify-center h-64" />
  ) : (
    <Card padding="p-8" className="text-center space-y-3">
      <RetryBanner
        variant="page"
        message={statusError || 'Could not load UpDown status.'}
        onRetry={fetchStatus}
        touchTarget="always"
        size="md"
      />
    </Card>
  )

  return (
    <div className="space-y-4">
      {fillLiveRegion}
      {statusError && (status || activeTab === 'analysis') && (
        <RetryBanner
          variant="inline"
          className="justify-between"
          message={status
            ? <>{statusError} Showing the last loaded status.</>
            : <>{/[.!?]$/.test(statusError.trim()) ? statusError : `${statusError}.`} Live controls are unavailable, but historical scorecard analysis remains available below.</>}
          onRetry={fetchStatus}
          touchTarget="always"
          size="md"
        />
      )}

      {/* Top Bar */}
      <Card>
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3">
          <PageHeader
            title="UpDown BTC Perp Longs"
            description="Open / Hold / Close — single-lot 0.01 BTC perpetual contract"
          />

          {status && (
            <MarketStatus
              connected={connected}
              status={status}
              subscribe={subscribeTicks}
              actions={marketActions}
            />
          )}
        </div>
      </Card>

      {status && (
        <>
          <PriceSourceControl status={status} onSwitched={fetchStatus} />

          <LiveTick subscribe={subscribeTicks} running={clockRunning}>
            {tick => <TimeWarningBanner timeRemaining={liveMarket(tick, status).timeRemaining} expiry={status.contract?.expiry} />}
          </LiveTick>
        </>
      )}

      <WorkspaceTabs
        label="UpDown sections"
        idPrefix="updown-tab"
        tabs={updownTabs}
        activeTab={activeTab}
        onChange={setActiveTab}
      />

      {/* Keep Manual Trading mounted (hidden + inert when inactive) once status is
          loaded so stateful forms preserve unsaved drafts, pending save/clear guards,
          and confirmed revision state across tab switches. Heavy charts stay conditionally mounted. */}
      {status ? (
        <div
          id="updown-tab-panel-manual"
          role="tabpanel"
          aria-labelledby="updown-tab-manual"
          hidden={!isManualTab}
          inert={!isManualTab}
        >
          {/* 3-column manual trading layout: TradeHistory + Price Charts + ContractSetup/PositionTracker */}
          <div className="grid grid-cols-1 lg:grid-cols-4 gap-4">
            <div className="flex flex-col gap-4">
              <PanelErrorBoundary title="Trade history" resetKeys={[chartSource]}>
                <TradeHistory />
              </PanelErrorBoundary>
            </div>
            <div className="lg:col-span-2 flex flex-col gap-4">
              {isManualTab && (
                <>
                  <PanelErrorBoundary title="BTC 1s chart" resetKeys={[chartSource, status?.contract?.expiry]} onRetry={reloadContractData}>
                    <SecondChart contract={status?.contract} held={upDip.data ? upDip.data.held ?? null : undefined} />
                  </PanelErrorBoundary>
                  {chartSource ? (
                    <PanelErrorBoundary title="Price chart" resetKeys={[chartSource]}>
                      <PriceChart
                        key={chartSource}
                        priceSource={chartSource}
                        subscribeTicks={subscribeTicks}
                        subscribeIndicators={subscribeIndicators}
                        getIndicators={getIndicators}
                        contract={status?.contract}
                        signalAnnotations={signalAnnotations}
                      />
                    </PanelErrorBoundary>
                  ) : (
                    <Card padding="p-8" className="text-center text-sm text-gray-400">Charts load once the price source setting can be read.</Card>
                  )}
                </>
              )}
            </div>
            <div className="flex flex-col gap-4">
              <PanelErrorBoundary title="Contract setup" resetKeys={[status?.contract?.expiry]} onRetry={reloadContractData}>
                <ContractSetup initialContract={status?.contract} held={upDip.data?.held} reloadHeld={upDip.load} />
              </PanelErrorBoundary>
              <PanelErrorBoundary title="Position tracker" resetKeys={[chartSource]} onRetry={fetchStatus}>
                <LiveTick subscribe={isManualTab ? subscribeTicks : undefined} running={isManualTab && isRunning}>
                  {tick => {
                    const { currentPrice, priceFresh } = liveMarket(tick, status)
                    return <PositionTracker initialPosition={status.position} currentPrice={currentPrice} priceFresh={priceFresh} onPositionChange={fetchStatus} />
                  }}
                </LiveTick>
              </PanelErrorBoundary>
            </div>
          </div>
        </div>
      ) : isManualTab && (
        <div
          id="updown-tab-panel-manual"
          role="tabpanel"
          aria-labelledby="updown-tab-manual"
        >
          {statusUnavailableCard}
        </div>
      )}

      {activeTab === 'analysis' && (
        <div
          id="updown-tab-panel-analysis"
          role="tabpanel"
          aria-labelledby="updown-tab-analysis"
        >
          <PanelErrorBoundary title="Scorecard analysis" resetKeys={[status?.stateSource]} onRetry={fetchStatus}>
            <Suspense fallback={<LoadingState message="Loading analysis..." className="flex items-center justify-center h-48" />}>
              <ScorecardAnalysis embedded />
            </Suspense>
          </PanelErrorBoundary>
        </div>
      )}

      {activeTab === 'signals' && (
        <div
          id="updown-tab-panel-signals"
          role="tabpanel"
          aria-labelledby="updown-tab-signals"
          className="space-y-4"
        >
          {status ? (
            <>
              <div className="flex flex-wrap items-center justify-end gap-2">
                <Button
                  onClick={() => setAudioEnabled(prev => !prev)}
                  aria-pressed={audioEnabled}
                  variant={audioEnabled ? 'primary' : 'secondary'}
                  size="compact-xs"
                  touchTarget="always"
                  className="shrink-0 gap-1.5 font-medium"
                  title={audioEnabled ? 'Disable paper-fill audio alerts' : 'Enable paper-fill audio alerts'}
                >
                  {audioEnabled ? <Volume2 size={14} aria-hidden="true" /> : <VolumeX size={14} aria-hidden="true" />}
                  <span>Paper-fill audio</span>
                </Button>
              </div>

              <p role="note" className="rounded-lg border border-amber-600/40 bg-amber-900/20 p-3 text-sm text-amber-200">
                <span className="font-semibold">Unproven signal.</span> This automated Open / Hold / Close signal has not yet proven as good as human intuition. In replays of past prices it lost money after costs, while the manual trades in Trade History were profitable. Treat it as context, not as a trade call.
              </p>

              {/* Full-width live signal strip */}
              <PanelErrorBoundary title="Live signal" resetKeys={[chartSource, status?.stateSource]} onRetry={fetchStatus}>
                <LiveTick subscribe={subscribeTicks} running={clockRunning}>
                  {tick => {
                    const { priceFresh, timeRemaining } = liveMarket(tick, status)
                    const expiryMs = parseExpiry(status.contract?.expiry)
                    const live = isRunning && priceFresh
                    return (
                      <LiveIndicators subscribe={subscribeIndicators} getSnapshot={getIndicators} selector={live ? raw => (raw === staleIndicators ? null : raw) : nullSelector}>
                        {liveIndicators => <SignalBanner
                          signal={signal || status.latestSignal}
                          indicators={liveIndicators}
                          timeRemaining={timeRemaining ?? (expiryMs - Date.now())}
                          position={status.position}
                        />}
                      </LiveIndicators>
                    )
                  }}
                </LiveTick>
              </PanelErrorBoundary>

              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <div className="flex flex-col gap-4">
                  <PanelErrorBoundary title="Timeframe signals" resetKeys={[chartSource, status?.stateSource]}>
                    <LiveTick subscribe={subscribeTicks} running={isRunning}>
                      {tick => (
                        <LiveIndicators subscribe={subscribeIndicators} getSnapshot={getIndicators} selector={selectTimeframes} isEqual={structuralEqual}>
                          {tfIndicators => <TimeframeGrid indicators={tfIndicators} tickMomentum={tick?.tickMomentum} />}
                        </LiveIndicators>
                      )}
                    </LiveTick>
                  </PanelErrorBoundary>
                  <PanelErrorBoundary title="Signal history" resetKeys={[status?.stateSource]} onRetry={fetchStatus}>
                    <SignalPanel key={status.stateSource} signal={signal || status.latestSignal} signalHistory={status.signalHistory} />
                  </PanelErrorBoundary>
                </div>
                <div className="flex flex-col gap-4">
                  <PanelErrorBoundary title="Up-dip setup" resetKeys={[chartSource]} onRetry={upDip.load}>
                    <UpDipPanel data={upDip.data} error={upDip.error} load={upDip.load} />
                  </PanelErrorBoundary>
                  <PanelErrorBoundary title="Scorecard & perp paper book" resetKeys={[status?.stateSource]} onRetry={fetchStatus}>
                    <CollapsibleSection as="button" title="Scorecard & perp paper book">
                      <LiveTick subscribe={subscribeTicks}>
                        {tick => (
                          <LiveIndicators
                            subscribe={subscribeIndicators}
                            getSnapshot={getIndicators}
                            selector={raw => (raw && raw === staleIndicators ? null : raw?.perp ?? null)}
                            isEqual={structuralEqual}
                          >
                            {indicatorPerp => {
                              const livePerp = indicatorPerp || (tick && tick === staleTick ? null : tick?.perp)
                              return <ScorecardPanel scorecard={status.scorecard} perp={livePerp || status.perp} onPerpReset={handlePerpReset} />
                            }}
                          </LiveIndicators>
                        )}
                      </LiveTick>
                    </CollapsibleSection>
                  </PanelErrorBoundary>
                </div>
              </div>
            </>
          ) : statusUnavailableCard}
        </div>
      )}

    </div>
  )
}
