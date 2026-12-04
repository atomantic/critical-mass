import RetryBanner from '../ui/RetryBanner'
import LoadingState from '../ui/LoadingState'
import Card from '../ui/Card'
import { formatUsd } from '../../utils/format.mjs'
import Button from '../ui/Button'
import PageHeader from '../ui/PageHeader'
import ServiceStatusBar from '../ui/ServiceStatusBar'
import useServiceAction from '../../hooks/useServiceAction'
import ConfirmDialog from '../ui/ConfirmDialog'
import { useState, useEffect, useLayoutEffect, useRef, useMemo, useSyncExternalStore } from 'react'
import { Link } from '../../lib/router'
import { Play, Square, RotateCcw, Volume2, VolumeX, BarChart3 } from '../icons'
import { useUpDownSocket } from '../../hooks/useUpDownSocket'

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

// Mounts children only while the disclosure is open, so a collapsed panel never
// subscribes to ticks or re-renders.
function Disclosure({ summary, className, children }) {
  const [open, setOpen] = useState(false)
  return (
    <details className={className} onToggle={e => setOpen(e.currentTarget.open)}>
      <summary className="min-h-11 px-4 py-3 cursor-pointer text-sm font-semibold">{summary}</summary>
      {open && children}
    </details>
  )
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

function MarketStatus({ connected, status, subscribe, actions }) {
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
}

export default function UpDownDashboard() {
  const { connected, subscribeTicks, indicators: rawIndicators, signal, scorecard: socketScorecard } = useUpDownSocket()
  // Flatten indicators.timeframes[tf].indicators into indicators[tf] for child components
  const indicators = useMemo(() => {
    if (!rawIndicators?.timeframes) return null
    const flat = {}
    for (const [tf, data] of Object.entries(rawIndicators.timeframes)) {
      flat[tf] = { ...data.indicators, score: data.score, scores: data.scores, candleCount: data.candleCount }
    }
    return flat
  }, [rawIndicators])
  const [confirmRestart, setConfirmRestart] = useState(false)
  const [restarting, setRestarting] = useState(false)
  const [restartError, setRestartError] = useState('')
  const [audioEnabled, setAudioEnabled] = useState(false)
  const notify = useNotify()
  const prevSignalRef = useRef(null)
  const [signalAnnotations, setSignalAnnotations] = useState([])
  const [fillAnnouncement, setFillAnnouncement] = useState(null)

  const seededRef = useRef(false)
  const { data: status, loading, error: statusError, reload: fetchStatus, invalidate: invalidateStatus } = useOwnedResource('/api/updown/status', {
    events: ['updown:signal', 'updown:scorecard', 'updown:state', 'updown:changed'],
    rooms: ['updown'],
    minIntervalMs: 2000,
    errorMessage: 'Could not load UpDown status.',
    onData: data => {
      // Seed signal annotations from backend history on first load.
      if (seededRef.current || !data?.signalHistory?.length) return
      seededRef.current = true
      const history = labelHistoryActions(data.signalHistory)
        .filter(s => s.filled !== false && ['OPEN', 'ADD', 'CLOSE'].includes(s.action))
        .map(s => ({ timestamp: s.timestamp, type: s.action, score: s.score ?? 0 }))
      setSignalAnnotations(prev => {
        const entries = new Map([...history, ...prev].map(entry => [`${entry.timestamp}:${entry.type}`, entry]))
        return [...entries.values()].sort((a, b) => a.timestamp - b.timestamp).slice(-100)
      })
    },
  })
  const upDip = useUpDip(Boolean(status))

  // Track signal changes for chart annotations and fill alerts
  useEffect(() => {
    if (!signal?.type) return
    const eventKey = `${signal.timestamp}:${signal.type}:${signal.action}:${signal.filled}`
    if (eventKey === prevSignalRef.current) return
    prevSignalRef.current = eventKey

    const action = signal.action
    const isFillAction = signal.filled === true && ['OPEN', 'ADD', 'CLOSE'].includes(action)
    const isLegacyDirectional = !action && signal.type !== 'NEUTRAL' && signal.type !== 'NO_TRADE_ZONE'
    if (isFillAction || isLegacyDirectional) {
      setSignalAnnotations(prev => {
        const entry = { timestamp: signal.timestamp ?? Date.now(), type: action || signal.type, score: signal.score ?? 0 }
        if (prev.some(s => s.timestamp === entry.timestamp && s.type === entry.type)) return prev
        return [...prev, entry].slice(-100)
      })
    }

    if (isFillAction) setFillAnnouncement({ eventKey, action })

    // Audio alert for Open / Add / Close
    if (audioEnabled && isFillAction) {
      const ctx = new (window.AudioContext || window.webkitAudioContext)()
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.frequency.value = action === 'CLOSE' ? 440 : 880
      gain.gain.value = 0.1
      osc.start()
      osc.stop(ctx.currentTime + 0.2)
      osc.onended = () => ctx.close()
    }
  }, [signal, audioEnabled])

  const { run: runServiceAction, busy: serviceBusy } = useServiceAction(async action => {
    // A pre-action status read must not overwrite the post-action state (#508).
    invalidateStatus()
    const failure = `Failed to ${action}`
    try {
      const result = await apiPost(`/api/updown/${action}`)
      if (!result.ok) throw new Error(describeMutationFailure(result, failure))
      await fetchStatus()
    } catch (error) {
      notify('error', error.message || failure)
    }
  })

  const handleRestart = async () => {
    setRestartError('')
    setRestarting(true)
    try {
      const res = await apiPost('/api/updown/restart')
      if (!res.ok || res.data?.success !== true) {
        setRestartError(describeMutationFailure(res, 'Restart request failed'))
        return
      }
      setConfirmRestart(false)
      notify('info', 'Gateway restart requested — reconnecting shortly.')
    } catch (err) {
      setRestartError(err.message || 'Restart request failed')
    } finally {
      setRestarting(false)
    }
  }

  const isRunning = status?.running || false

  // A source switch remounts the charts so they reload history at the new venue.
  const chartSource = Object.hasOwn(PRICE_SOURCE_LABELS, status?.priceSource ?? '') ? status.priceSource : null

  // Keep this region mounted before status loads. A keyed child also lets
  // consecutive fills with the same action update the announcement.
  const fillLiveRegion = (
    <div aria-live="polite" aria-atomic="true" className="sr-only">
      {fillAnnouncement && <span key={fillAnnouncement.eventKey}>UpDown paper fill: {fillAnnouncement.action}</span>}
    </div>
  )

  if (loading && !status && !statusError) {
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
  if (!status) {
    return (
      <div className="bg-gray-800 rounded-lg p-8 text-center space-y-3">
        {fillLiveRegion}
        <PageHeader title="UpDown BTC Perp Longs" className="justify-center" />
        <RetryBanner
          variant="page"
          message={statusError || 'Could not load UpDown status.'}
          onRetry={fetchStatus}
          touchTarget="always"
          size="md"
        />
      </div>
    )
  }

  return (
    <div className="space-y-4">
      {fillLiveRegion}
      {statusError && (
        <RetryBanner
          variant="inline"
          className="justify-between"
          message={<>{statusError} Showing the last loaded status.</>}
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
            description="Open / Add / Hold / Close — 0.01 BTC perpetual contract per Open or Add"
            actions={
              <Link
                to="/updown/analysis"
                className="flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1.5 px-2.5 py-1.5 bg-gray-700 hover:bg-gray-600 rounded-sm text-xs text-gray-300 hover:text-white transition-colors"
                title="Scorecard Analysis"
              >
                <BarChart3 size={14} />
                <span className="sr-only sm:not-sr-only">Analysis</span>
              </Link>
            }
          />

          <MarketStatus
            connected={connected}
            status={status}
            subscribe={subscribeTicks}
            actions={<>
              {/* Audio toggle */}
              <Button
                onClick={() => setAudioEnabled(!audioEnabled)}
                variant={audioEnabled ? 'primary' : 'secondary'} size="icon" touchTarget="always" className="shrink-0"
                title={audioEnabled ? 'Disable audio alerts' : 'Enable audio alerts'}
                aria-label={audioEnabled ? 'Disable audio alerts' : 'Enable audio alerts'}
              >
                {audioEnabled ? <Volume2 size={14} /> : <VolumeX size={14} />}
              </Button>

              {/* Restart server */}
              <Button
                onClick={() => {
                  setRestartError('')
                  setConfirmRestart(true)
                }}
                variant="secondary" size="icon" touchTarget="always" className="shrink-0"
                title="Restart server (pm2)"
                aria-label="Restart server"
              >
                <RotateCcw size={14} />
              </Button>

              {/* Start/Stop */}
              {isRunning ? (
                <Button
                  onClick={() => runServiceAction('stop')}
                  disabled={serviceBusy}
                  variant="destructive" size="compact" touchTarget="always" className="shrink-0 font-medium gap-1.5"
                >
                  <Square size={14} />
                  {serviceBusy ? '...' : 'Stop'}
                </Button>
              ) : (
                <Button
                  onClick={() => runServiceAction('start')}
                  disabled={serviceBusy}
                  variant="success" size="compact" touchTarget="always" className="shrink-0 font-medium gap-1.5"
                >
                  <Play size={14} />
                  {serviceBusy ? '...' : 'Start'}
                </Button>
              )}
            </>}
          />
        </div>
      </Card>

      {confirmRestart && (
        <ConfirmDialog
          title="Restart the gateway?"
          description="This restarts the Critical Mass gateway server (critical-mass) via PM2. Active dashboards will briefly disconnect."
          variant="danger"
          confirmLabel="Restart gateway"
          busyLabel="Restarting..."
          touchTarget="always"
          busy={restarting}
          error={restartError}
          onConfirm={handleRestart}
          onClose={() => setConfirmRestart(false)}
        />
      )}

      <PriceSourceControl status={status} onSwitched={fetchStatus} />

      <LiveTick subscribe={subscribeTicks} running={isRunning}>
        {tick => <TimeWarningBanner timeRemaining={liveMarket(tick, status).timeRemaining} expiry={status.contract?.expiry} />}
      </LiveTick>

      {/* 3-column layout: TimeframeGrid/Signal/History + Price Chart + Scorecard/Setup/Position */}
      <div className="grid grid-cols-1 lg:grid-cols-4 gap-4">
        <div className="flex flex-col gap-4">
          <LiveTick subscribe={subscribeTicks} running={isRunning}>
            {tick => <>
              <TimeframeGrid indicators={rawIndicators} tickMomentum={tick?.tickMomentum} />
              <SignalPanel signal={signal || status.latestSignal} indicators={isRunning && liveMarket(tick, status).priceFresh ? rawIndicators : null} position={status.position} />
            </>}
          </LiveTick>
          <TradeHistory />
        </div>
        <div className="lg:col-span-2 flex flex-col gap-4">
          <SecondChart contract={status?.contract} held={upDip.data ? upDip.data.held ?? null : undefined} />
          {chartSource ? (
            <PriceChart
              key={chartSource}
              priceSource={chartSource}
              subscribeTicks={subscribeTicks}
              indicators={indicators}
              weeklyTrend={rawIndicators?.weeklyTrend}
              dailySMA={rawIndicators?.dailySMA}
              contract={status?.contract}
              signalAnnotations={signalAnnotations}
            />
          ) : (
            <div className="bg-gray-800 rounded-lg p-8 text-center text-sm text-gray-400">Charts load once the price source setting can be read.</div>
          )}
        </div>
        <div className="flex flex-col gap-4">
          <LiveTick subscribe={subscribeTicks} running={isRunning}>
            {tick => {
              const { priceFresh, timeRemaining } = liveMarket(tick, status)
              const expiryMs = parseExpiry(status.contract?.expiry)
              return <SignalBanner
                signal={signal || status.latestSignal}
                indicators={isRunning && priceFresh ? rawIndicators : null}
                timeRemaining={timeRemaining ?? (expiryMs - Date.now())}
                position={status.position}
              />
            }}
          </LiveTick>
          <ContractSetup initialContract={status?.contract} />
          <LiveTick subscribe={subscribeTicks} running={isRunning}>
            {tick => {
              const { currentPrice, priceFresh } = liveMarket(tick, status)
              return <PositionTracker initialPosition={status.position} currentPrice={currentPrice} priceFresh={priceFresh} />
            }}
          </LiveTick>
          <UpDipPanel data={upDip.data} error={upDip.error} load={upDip.load} />
          <Disclosure className="bg-gray-800 rounded-lg border border-gray-700" summary="Scorecard & perp paper book">
            <LiveTick subscribe={subscribeTicks}>
              {tick => <ScorecardPanel scorecard={socketScorecard || status.scorecard} perp={rawIndicators?.perp || tick?.perp || status.perp} />}
            </LiveTick>
          </Disclosure>
        </div>
      </div>

    </div>
  )
}
