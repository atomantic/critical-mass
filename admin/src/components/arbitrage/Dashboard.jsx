import ConfirmDialog from '../ui/ConfirmDialog'
import { FormInput } from '../ui/FormControls'
import SaveBar from '../ui/SaveBar'
import Button from '../ui/Button'
import { useState, useEffect, useCallback, useRef } from 'react'
import useRealtimeRefresh from '../../hooks/useRealtimeRefresh'
import { useDraftConfig } from '../../hooks/useDraftConfig'
import { createRequestOwner } from '../../utils/requestOwner.mjs'
import { getRealtimeClient } from '../../lib/realtime'
import { apiGet, apiPost, apiPut, apiDelete, describeMutationFailure } from '../../utils/apiClient'
import { useNotify } from '../useToast'

const ROOM = 'arbitrage'
// Bumped with the gateway's ARBITRAGE_DASHBOARD_VERSION whenever the page and
// the API change together, so a stale admin build says so instead of quietly
// rendering the old table.
const DASHBOARD_VERSION = 4
const EVENTS = ['arbitrage:status', 'arbitrage:alert']

const fmtUsd = (value, digits = 0) => Number.isFinite(value)
  ? `$${value.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`
  : '-'
const fmtPrice = (value) => Number.isFinite(value)
  ? value.toLocaleString('en-US', { maximumFractionDigits: value >= 100 ? 2 : 6 })
  : '-'
const fmtBps = (value) => Number.isFinite(value) ? `${value > 0 ? '+' : ''}${Math.round(value).toLocaleString('en-US')} bps` : '-'
const fmtTime = (ts) => ts ? new Date(ts).toLocaleString() : '-'
const fmtDuration = (from, to) => {
  const ms = Date.parse(to) - Date.parse(from)
  if (!Number.isFinite(ms) || ms < 0) return '-'
  const minutes = Math.round(ms / 60_000)
  if (minutes < 60) return `${minutes}m`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

// Colored by the executable edge (bid/ask through real depth, fees on every
// leg), never by mid: a wide book's mid can look 28% rich while its bid loses.
const edgeClass = (pair, alertBps) => {
  if (pair.priceBasis !== 'executable') return 'text-gray-400'
  if (!Number.isFinite(pair.edgeBps)) return 'text-gray-400'
  if (pair.edgeBps >= alertBps) return 'text-green-300 font-semibold'
  if (pair.edgeBps > 0) return 'text-yellow-300'
  return 'text-gray-300'
}
const fmtSpread = (bps) => Number.isFinite(bps) ? `${(bps / 100).toFixed(bps < 10 ? 3 : 2)}%` : '-'
const fmtCompactUsd = (value) => {
  if (!Number.isFinite(value)) return '-'
  if (value >= 1_000_000) return `$${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `$${(value / 1_000).toFixed(1)}k`
  return `$${Math.round(value)}`
}

const SOURCE_LABELS = {
  home: 'home',
  parity: '1:1',
  venue: 'on venue',
  external: 'reference FX',
}

const SETTINGS_FIELDS = [
  { key: 'alertMinNetBps', label: 'Alert at net edge (bps, after fees)', step: 1 },
  { key: 'minAlertNotionalUsd', label: 'Minimum executable size ($)', step: 100 },
  { key: 'dislocationAlertBps', label: 'Watch-only alert (bps, pairs with no round trip)', step: 10 },
  { key: 'dislocationMaxSpreadBps', label: 'Watch-only max spread (bps)', step: 10 },
  { key: 'notionalUsd', label: 'Quote routes at ($)', step: 100 },
  { key: 'confirmPolls', label: 'Polls to confirm', step: 1 },
  { key: 'closeAfterPolls', label: 'Polls to close', step: 1 },
]

function useArbitrageSocketStatus() {
  const [connected, setConnected] = useState(false)
  useEffect(() => {
    const socket = getRealtimeClient()
    const onConnect = () => setConnected(true)
    const onDisconnect = () => setConnected(false)
    socket.on('connect', onConnect)
    socket.on('disconnect', onDisconnect)
    setConnected(socket.connected)
    return () => {
      socket.off('connect', onConnect)
      socket.off('disconnect', onDisconnect)
    }
  }, [])
  return connected
}

function OpportunityCard({ alert, onDismiss }) {
  const m = alert.current || {}
  const isOpportunity = alert.type === 'opportunity'
  const open = alert.status === 'open'
  const tone = isOpportunity
    ? (open ? 'border-green-600 bg-green-900/30' : 'border-gray-700 bg-gray-900/40')
    : (open ? 'border-yellow-700 bg-yellow-900/20' : 'border-gray-700 bg-gray-900/40')
  return (
    <div className={`rounded-lg border p-3 ${tone}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className={`text-xs px-1.5 py-0.5 rounded-sm ${isOpportunity ? 'bg-green-700 text-white' : 'bg-yellow-700 text-black'}`}>
              {isOpportunity ? 'Opportunity' : 'Dislocation'}
            </span>
            <span className="text-white font-semibold">{alert.venueLabel}</span>
            <span className="text-gray-300">{alert.pair}</span>
            {!open && <span className="text-xs text-gray-400">closed</span>}
          </div>
          {isOpportunity ? (
            <p className="mt-1 text-sm text-gray-200">
              Buy BTC via <b>{m.buyPair}</b>, sell via <b>{m.sellPair}</b>
              {Array.isArray(m.legs) && <span className="text-gray-400"> ({m.legs.map(l => `${l.from}→${l.to}`).join(', ')})</span>}
            </p>
          ) : (
            <p className="mt-1 text-sm text-gray-200">
              Watch only: this pair cannot round-trip on {alert.venueLabel} (no on-venue {String(alert.pair).split('/')[1]} conversion), so the edge uses reference FX.
            </p>
          )}
        </div>
        {!alert.dismissed && (
          <Button onClick={() => onDismiss(alert.id)} variant="quiet" size="xs" touchTarget="always" className="shrink-0">Dismiss</Button>
        )}
      </div>
      <div className="mt-2 grid grid-cols-2 sm:grid-cols-4 gap-x-4 gap-y-1 text-sm">
        {isOpportunity ? (
          <>
            <div><span className="text-gray-400">Net edge </span><span className="text-green-300 font-semibold">{fmtBps(m.netBps)}</span></div>
            <div><span className="text-gray-400">Est. profit </span><span className="text-white">{fmtUsd(m.profitUsd)}</span><span className="text-gray-400"> at {fmtUsd(m.notionalUsd)}</span></div>
            <div><span className="text-gray-400">Profitable up to </span><span className="text-white">{fmtUsd(m.largestProfitableUsd)}</span></div>
            <div><span className="text-gray-400">Peak </span><span className="text-white">{fmtBps(alert.peak?.netBps)} / {fmtUsd(alert.peak?.profitUsd)}</span></div>
          </>
        ) : (
          <>
            <div><span className="text-gray-400">Top-of-book edge </span><span className="text-yellow-300 font-semibold">{fmtBps(m.edgeBps ?? m.deviationBps)}</span>{m.edgeSide && <span className="text-gray-400"> ({m.edgeSide} here)</span>}</div>
            <div><span className="text-gray-400">Top of book </span><span className="text-white">{fmtCompactUsd(m.topBidHome)} bid / {fmtCompactUsd(m.topAskHome)} ask</span></div>
            <div><span className="text-gray-400">Spread </span><span className="text-white">{fmtBps(m.spreadBps)}</span></div>
            <div><span className="text-gray-400">Peak </span><span className="text-white">{fmtBps(alert.peak?.edgeBps ?? alert.peak?.deviationBps)}</span></div>
          </>
        )}
      </div>
      <div className="mt-1 text-xs text-gray-400">
        Opened {fmtTime(alert.openedAt)} · lasted {fmtDuration(alert.openedAt, alert.closedAt || alert.lastSeenAt)} · {alert.polls} polls
      </div>
    </div>
  )
}

function VenueCard({ venue, status, alertBps }) {
  const analysis = venue?.analysis
  const topRoute = analysis?.routes?.[0]
  return (
    <div className="bg-gray-800 rounded-lg p-4 border border-gray-700 min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
        <h3 className="text-white font-semibold">{status.label}</h3>
        <div className="text-xs text-gray-400 flex flex-wrap gap-x-3">
          <span>Fee {status.takerFeeBps} bps/leg</span>
          {analysis && <span>Reference {fmtUsd(analysis.medianImplied)}</span>}
          {status.at && <span>{fmtTime(status.at)}</span>}
        </div>
      </div>
      {!status.enabled && <p className="text-sm text-gray-400">Not monitored.</p>}
      {status.enabled && status.ok === false && <p role="alert" className="text-sm text-red-300">Unavailable: {status.error}</p>}
      {status.enabled && !venue && status.ok === null && <p className="text-sm text-gray-400">Waiting for the first poll.</p>}
      {analysis && (
        <>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-gray-400 border-b border-gray-700">
                  <th className="py-1 pr-3 font-normal">Pair</th>
                  <th className="py-1 pr-3 font-normal text-right" title="Best ask, in the pair's quote currency: what a market buy pays first">Market buy (ask)</th>
                  <th className="py-1 pr-3 font-normal text-right" title="Best bid, in the pair's quote currency: what a market sell gets first">Market sell (bid)</th>
                  <th className="py-1 pr-3 font-normal text-right" title="(ask - bid) / mid">Spread</th>
                  <th className="py-1 pr-3 font-normal text-right" title={`Size available at the best price, in ${analysis.home}`}>Size at buy / sell</th>
                  <th className="py-1 pr-3 font-normal text-right" title="Best of: sell here and buy back on another pair, or buy here and sell on another pair. Real depth, taker fee on every leg.">Exec. edge</th>
                  <th className="py-1 font-normal">Conversion</th>
                </tr>
              </thead>
              <tbody>
                {analysis.pairs.map(p => {
                  const indicative = p.priceBasis !== 'executable'
                  return (
                    <tr key={p.symbol} className={`border-b border-gray-800 ${indicative ? 'opacity-60' : ''}`}>
                      <td className="py-1 pr-3 text-white whitespace-nowrap">
                        {p.pair}
                        {indicative && <span className="ml-1 text-xs px-1 py-0.5 rounded-sm bg-gray-700 text-gray-300" title="No on-venue conversion back to the home currency, so this pair cannot complete a round trip here.">no round trip</span>}
                      </td>
                      <td className="py-1 pr-3 text-right text-gray-300 tabular-nums">{fmtPrice(p.ask)}</td>
                      <td className="py-1 pr-3 text-right text-gray-300 tabular-nums">{fmtPrice(p.bid)}</td>
                      <td className={`py-1 pr-3 text-right tabular-nums ${p.spreadBps > 100 ? 'text-yellow-300' : 'text-gray-300'}`}>{fmtSpread(p.spreadBps)}</td>
                      <td className="py-1 pr-3 text-right text-gray-300 tabular-nums whitespace-nowrap">{fmtCompactUsd(p.topAskHome)} / {fmtCompactUsd(p.topBidHome)}</td>
                      <td className={`py-1 pr-3 text-right tabular-nums whitespace-nowrap ${edgeClass(p, alertBps)}`}>
                        {fmtBps(p.edgeBps)}{p.edgeSide && Number.isFinite(p.edgeBps) && p.edgeBps > 0 ? ` ${p.edgeSide}` : ''}{p.depthLimited ? '*' : ''}
                      </td>
                      <td className="py-1 text-xs text-gray-400 whitespace-nowrap">
                        {SOURCE_LABELS[p.conversionSource] || 'none'}{p.conversionPath?.length ? ` (${p.conversionPath.join(' → ')})` : ''}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          {analysis.unconvertible?.length > 0 && (
            <p className="mt-2 text-xs text-gray-400">No on-venue conversion for {analysis.unconvertible.join(', ')}: priced from top of book at reference FX, watch only, never an opportunity.</p>
          )}
          {analysis.pairs.some(p => p.depthLimited) && (
            <p className="mt-1 text-xs text-gray-400">* The order book ran out before the quoted size.</p>
          )}
          {venue.failedBooks?.length > 0 && (
            <p className="mt-1 text-xs text-yellow-300">{venue.failedBooks.length} order book(s) failed to load this poll.</p>
          )}
          {topRoute && (
            <p className="mt-2 text-xs text-gray-300">
              Best loop: buy via {topRoute.buyPair}, sell via {topRoute.sellPair}: <span className={topRoute.atNotional.netBps > 0 ? 'text-green-300' : 'text-gray-400'}>{fmtBps(topRoute.atNotional.netBps)}</span> net at {fmtUsd(analysis.notionalUsd)} (gross {fmtBps(topRoute.grossBps)})
            </p>
          )}
        </>
      )}
    </div>
  )
}

function settingsDraft(config) {
  if (!config) return null
  return {
    ...Object.fromEntries(SETTINGS_FIELDS.map(({ key }) => [key, String(config[key] ?? '')])),
    pollIntervalMs: config.pollIntervalMs,
    venues: Object.fromEntries(Object.entries(config.venues ?? {}).map(([id, venue]) => [
      id, { enabled: venue.enabled, takerFeeBps: String(venue.takerFeeBps ?? '') },
    ])),
  }
}

export default function ArbitrageDashboard() {
  const connected = useArbitrageSocketStatus()
  const notify = useNotify()
  const [status, setStatus] = useState(null)
  const [snapshot, setSnapshot] = useState(null)
  const [alerts, setAlerts] = useState(null)
  const [loadError, setLoadError] = useState(null)
  const [polling, setPolling] = useState(false)
  const [clearHistoryOpen, setClearHistoryOpen] = useState(false)
  const [clearingHistory, setClearingHistory] = useState(false)
  const clearingHistoryRef = useRef(false)
  const [configWriting, setConfigWriting] = useState(false)
  const configWriteActive = useRef(false)
  const confirmedConfig = useRef(null)
  const [refreshOwner] = useState(createRequestOwner)
  const [configWarning, setConfigWarning] = useState(null)
  const [showDismissed, setShowDismissed] = useState(false)

  const refresh = useCallback(async () => {
    const token = refreshOwner.claim()
    const options = { signal: refreshOwner.getSignal() }
    const results = await Promise.all([
      apiGet('/api/arbitrage/status', options),
      apiGet('/api/arbitrage/snapshot', options),
      apiGet('/api/arbitrage/alerts?limit=200', options),
    ]).catch(error => {
      if (error.name === 'AbortError') return null
      throw error
    })
    if (!results || !refreshOwner.owns(token)) return null
    const [s, snap, list] = results
    if (!s.ok || !snap.ok || !list.ok) {
      setLoadError('Could not load the arbitrage monitor.')
      return null
    }
    confirmedConfig.current = s.data?.config
    setLoadError(null)
    setStatus(s.data)
    setSnapshot(snap.data)
    setAlerts(Array.isArray(list.data?.items) ? list.data.items : [])
    return s.data?.config
  }, [refreshOwner])

  useEffect(() => {
    refresh()
    return () => refreshOwner.invalidate()
  }, [refresh, refreshOwner])
  useRealtimeRefresh({ events: EVENTS, rooms: [ROOM], minIntervalMs: 2000, onRefresh: refresh })

  const config = status?.config
  const saveConfig = async updates => {
    if (configWriteActive.current) throw new Error('Configuration is already being saved.')
    configWriteActive.current = true
    setConfigWriting(true)
    try {
      const result = await apiPut('/api/arbitrage/config', updates)
      const persisted = result.data?.persistence?.configSaved === true && result.data.config
      if (!result.ok && !persisted) throw new Error(describeMutationFailure(result, 'Could not save settings'))
      refreshOwner.invalidate()
      if (result.data?.persistence?.alertStateSaved === false) {
        setConfigWarning(result.error || 'Configuration saved, but alert state could not be written.')
      }
      const previous = confirmedConfig.current
      const confirmed = result.data?.config || { ...previous, ...updates, venues: { ...previous?.venues } }
      if (!result.data?.config) {
        for (const [id, patch] of Object.entries(updates.venues ?? {})) {
          confirmed.venues[id] = { ...confirmed.venues[id], ...patch }
        }
      }
      confirmedConfig.current = confirmed
      setStatus(prev => ({ ...prev, config: confirmed }))
      await refresh()
      return confirmedConfig.current ?? confirmed
    } finally {
      configWriteActive.current = false
      setConfigWriting(false)
    }
  }

  const handleToggleEnabled = async () => {
    if (configWriteActive.current) return
    try {
      await saveConfig({ enabled: !config.enabled })
    } catch (error) {
      notify('error', error.message)
    }
  }

  const handlePoll = async () => {
    setPolling(true)
    try {
      const result = await apiPost('/api/arbitrage/poll')
      if (!result.ok) notify('error', describeMutationFailure(result, 'Poll failed'))
      await refresh()
    } finally {
      setPolling(false)
    }
  }

  const handleDismiss = async (id) => {
    const result = await apiPost(`/api/arbitrage/dismiss/${encodeURIComponent(id)}`)
    if (!result.ok) notify('error', describeMutationFailure(result, 'Could not dismiss'))
    await refresh()
  }

  const handleClearHistory = async () => {
    if (clearingHistoryRef.current) return
    clearingHistoryRef.current = true
    setClearingHistory(true)
    try {
      const result = await apiDelete('/api/arbitrage/alerts')
      if (!result.ok) {
        notify('error', describeMutationFailure(result, 'Could not clear history'))
        return
      }
      setClearHistoryOpen(false)
      await refresh()
    } finally {
      clearingHistoryRef.current = false
      setClearingHistory(false)
    }
  }

  const saveSettings = async (draft, baseline) => {
    const updates = {}
    for (const { key } of SETTINGS_FIELDS) {
      if (draft[key] !== baseline[key]) updates[key] = Number(draft[key])
    }
    if (draft.pollIntervalMs !== baseline.pollIntervalMs) updates.pollIntervalMs = Math.round(Number(draft.pollIntervalMs))
    const venues = {}
    for (const [id, venue] of Object.entries(draft.venues)) {
      const saved = baseline.venues[id]
      const patch = {}
      if (venue.enabled !== saved.enabled) patch.enabled = venue.enabled
      if (venue.takerFeeBps !== saved.takerFeeBps) patch.takerFeeBps = Number(venue.takerFeeBps)
      if (Object.keys(patch).length) venues[id] = patch
    }
    if (Object.keys(venues).length) updates.venues = venues
    if (Object.keys(updates).length) return settingsDraft(await saveConfig(updates))
  }

  const { draft, dirty, saving, setField, reset, submit } = useDraftConfig({ saved: settingsDraft(config), save: saveSettings })
  const editVenue = (id, key, value) => {
    setField('venues', venues => ({ ...venues, [id]: { ...venues[id], [key]: value } }))
  }

  // Dismissed alerts drop out of both lists; one collapsed toggle brings them back.
  const visible = (alerts || []).filter(a => !a.dismissed)
  const dismissed = (alerts || []).filter(a => a.dismissed)
  const openAlerts = visible.filter(a => a.status === 'open')
  const openOpportunities = openAlerts.filter(a => a.type === 'opportunity')
  const openDislocations = openAlerts.filter(a => a.type === 'dislocation')
  const history = visible.filter(a => a.status !== 'open')
  const enabled = Boolean(config?.enabled)

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-2xl font-bold text-white">Arbitrage Monitor</h1>
          <p className="text-sm text-gray-400">Same-exchange BTC price slippage across currency pairs, from public order books. Alerts only: nothing here places orders.</p>
        </div>
        <div className="flex items-center gap-2">
          <span className={`w-2 h-2 rounded-full ${connected ? 'bg-green-500' : 'bg-red-500'}`} />
          <span className={`text-xs ${connected ? 'text-green-400' : 'text-red-400'}`}>{connected ? 'Live' : 'Offline'}</span>
        </div>
      </div>

      {status?.dashboardVersion > DASHBOARD_VERSION && (
        <div role="alert" className="rounded-lg border border-yellow-700 bg-yellow-900/30 p-3 text-sm text-yellow-200">
          This page is older than the gateway. Rebuild the admin UI (<code>npm run build</code>, or <code>docker compose up -d --build</code> for Docker) and reload.
        </div>
      )}

      {configWarning && <p role="alert" className="text-yellow-300">{configWarning}</p>}

      {loadError && (
        <div role="alert" className="flex items-center justify-between gap-2 text-sm text-red-400">
          <span>{loadError}</span>
          <Button onClick={refresh} variant="secondary" size="compact" touchTarget="always">Retry</Button>
        </div>
      )}

      <div className="bg-gray-800 rounded-lg p-4 border border-gray-700">
        <div className="flex flex-wrap items-center gap-4">
          <div className="flex items-center gap-2">
            <span className={`w-2.5 h-2.5 rounded-full ${status?.running ? 'bg-green-500 animate-pulse' : 'bg-gray-500'}`} />
            <span className={status?.running ? 'text-green-400' : 'text-gray-400'}>
              {!status ? 'Loading...' : !enabled ? 'Disabled' : status.running ? 'Monitoring' : 'Stopped'}
            </span>
          </div>
          {status && (
            <div className="text-sm text-gray-400 flex flex-wrap gap-x-4">
              <span>Polls: {status.pollCount}</span>
              <span>Last poll: {fmtTime(status.lastPollAt)}</span>
              <span>Open opportunities: <span className={status.openOpportunities ? 'text-green-300 font-semibold' : ''}>{status.openOpportunities}</span></span>
              {status.referenceFx?.enabled && <span>Reference FX: {status.referenceFx.error ? 'unavailable' : fmtTime(status.referenceFx.fetchedAt)}</span>}
            </div>
          )}
          <div className="ml-auto flex flex-wrap gap-2">
            <Button onClick={handlePoll} disabled={!enabled || polling} variant="primary" size="compact" touchTarget="always">
              {polling ? 'Polling...' : 'Poll now'}
            </Button>
            <Button onClick={handleToggleEnabled} disabled={!config || configWriting || saving} variant={enabled ? 'warning' : 'success'} size="compact" touchTarget="always">
              {enabled ? 'Disable monitor' : 'Enable monitor'}
            </Button>
          </div>
        </div>
      </div>

      <section className="space-y-3">
        <h2 className="text-lg font-semibold text-white">Open opportunities</h2>
        {alerts && openOpportunities.length === 0 && <p className="text-sm text-gray-400">No executable cross-pair opportunities right now.</p>}
        {openOpportunities.map(a => <OpportunityCard key={a.id} alert={a} onDismiss={handleDismiss} />)}
      </section>

      <section className="space-y-3">
        <h2 className="text-lg font-semibold text-white">Venues</h2>
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
          {(status?.venues || []).map(v => (
            <VenueCard key={v.id} status={v} venue={snapshot?.venues?.[v.id]} alertBps={config?.alertMinNetBps ?? 50} />
          ))}
        </div>
      </section>

      {openDislocations.length > 0 && (
        <section className="space-y-3">
          <h2 className="text-sm font-semibold text-gray-300">Watch only ({openDislocations.length})</h2>
          <p className="text-xs text-gray-400">Pairs with no round trip on their exchange whose book is still tight. Informational, not actionable.</p>
          {openDislocations.map(a => <OpportunityCard key={a.id} alert={a} onDismiss={handleDismiss} />)}
        </section>
      )}

      {draft && (
        <section className="bg-gray-800 rounded-lg p-4 border border-gray-700">
          <h2 className="text-lg font-semibold text-white mb-4">Alert settings</h2>
          <fieldset disabled={configWriting || saving} className="min-w-0 space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              {SETTINGS_FIELDS.map(({ key, label, step }) => (
                <FormInput key={key} label={label} type="number" rawNumber step={step} value={draft[key]}
                  onChange={value => setField(key, value)} />
              ))}
              <FormInput label="Poll every (seconds)" density="standard" type="number" step={5}
                value={Math.round(Number(draft.pollIntervalMs) / 1000)}
                onChange={value => setField('pollIntervalMs', value * 1000)} />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              {Object.entries(draft.venues || {}).map(([id, v]) => (
                <div key={id} className="bg-gray-900/50 rounded-sm p-2 text-sm text-gray-300 space-y-1">
                  <label className="flex items-center gap-2">
                    <input type="checkbox" checked={Boolean(v.enabled)} onChange={event => editVenue(id, 'enabled', event.target.checked)} />
                    <span className="text-white">{status?.venues?.find(s => s.id === id)?.label || id}</span>
                  </label>
                  <FormInput label="Taker fee (bps)" type="number" rawNumber step={1} value={v.takerFeeBps}
                    onChange={value => editVenue(id, 'takerFeeBps', value)}
                    className="grid grid-cols-[auto_5rem] items-center gap-2" />
                </div>
              ))}
            </div>
            <p className="text-xs text-gray-400">Net edges subtract the taker fee on every leg (FX, buy, sell). Set your own fee tier so alerts match what you would pay. Kraken is read from public data only; it is not a trading venue here.</p>
          </fieldset>
          <SaveBar className="mt-4" dirty={dirty} saving={saving} disabled={configWriting} onSave={submit}
            onDiscard={reset} saveLabel="Save settings" size="compact" touchTarget="always" />
        </section>
      )}

      {clearHistoryOpen && (
        <ConfirmDialog
          title="Clear Alert History"
          description="Permanently remove historical arbitrage alerts? Open alerts will remain."
          confirmLabel="Clear History"
          busyLabel="Clearing…"
          touchTarget="always"
          busy={clearingHistory}
          onConfirm={handleClearHistory}
          onClose={() => setClearHistoryOpen(false)}
        />
      )}
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold text-white">History</h2>
          {history.length + dismissed.filter(a => a.status !== 'open').length > 0 && <Button onClick={() => setClearHistoryOpen(true)} disabled={clearingHistory} variant="quiet-danger" size="xs" touchTarget="always">Clear history</Button>}
        </div>
        {alerts && history.length === 0 && <p className="text-sm text-gray-400">No closed alerts yet.</p>}
        {history.map(a => <OpportunityCard key={a.id} alert={a} onDismiss={handleDismiss} />)}
      </section>

      {dismissed.length > 0 && (
        <section className="space-y-3">
          <Button onClick={() => setShowDismissed(v => !v)} aria-expanded={showDismissed} variant="quiet" size="xs" touchTarget="always">
            {showDismissed ? 'Hide' : 'Show'} {dismissed.length} dismissed {dismissed.length === 1 ? 'alert' : 'alerts'}
          </Button>
          {showDismissed && dismissed.map(a => <OpportunityCard key={a.id} alert={a} onDismiss={handleDismiss} />)}
        </section>
      )}
    </div>
  )
}
