import RetryBanner from '../ui/RetryBanner'
import LoadingState from '../ui/LoadingState'
import EmptyState from '../ui/EmptyState'
import { plural } from '../../utils/plural.mjs'
import { formatDateTime, formatUsd, formatDuration } from '../../utils/format.mjs'
import ConfirmDialog from '../ui/ConfirmDialog'
import { DurationInput, FormCheckbox, FormFieldset, FormInput, FormSelect } from '../ui/FormControls'
import StickySaveBar from '../ui/StickySaveBar'
import Button from '../ui/Button'
import StatusAlert from '../ui/StatusAlert'
import PageHeader from '../ui/PageHeader'
import Card from '../ui/Card'
import PanelErrorBoundary from '../ui/PanelErrorBoundary'
import ServiceStatusBar from '../ui/ServiceStatusBar'
import StatusBadge from '../ui/StatusBadge'
import ToggleSwitch from '../ui/ToggleSwitch'
import WorkspaceTabs from '../ui/WorkspaceTabs'
import { DARK_SURFACE_TOKENS } from '../ui/contrastTokens.mjs'
import ScrollableTableRegion from '../ui/ScrollableTableRegion'
import InfoTooltip from '../ui/InfoTooltip'
import VirtualizedList from '../ui/VirtualizedList'
import useServiceAction from '../../hooks/useServiceAction'
import { useQueryTab } from '../../hooks/useQueryTab'
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useOwnedResource } from '../../hooks/useOwnedResource'
import { useRealtimeConnection } from '../../hooks/useRealtimeConnection'
import { useDraftConfig } from '../../hooks/useDraftConfig'
import { useMutationLocks } from '../../hooks/useMutationLocks'
import { apiGet, apiPost, apiPut, apiDelete, describeMutationFailure } from '../../utils/apiClient'
import { loadAlertPages } from '../../utils/pagedAlerts'
import { formatOperatorErrorText, formatOperatorReason } from '../../utils/formatOperatorError.mjs'
import { useNotify } from '../useToast'
import { Link } from '../../lib/router'
import { arbitrage as arbitrageSection } from '../../../../shared/settings-sections.mjs'
import { formatDurationBound, parseStrictNumber, validateFields, validateNumericField } from '../../utils/formValidation.mjs'

const ROOM = 'arbitrage'
const ARBITRAGE_TAB_IDS = Object.freeze(['monitor', 'settings'])
const normalizePairKey = (pair) => String(pair || '').trim().toUpperCase().replace(/\//g, '-')
const fundDashboardPath = (fund) => `/${fund.name}/${fund.pair ?? fund.productId}`
const findActiveMatchingFund = (funds, venueId, pair) => {
  if (!Array.isArray(funds) || !venueId || !pair) return null
  const exchangeKey = String(venueId).trim().toLowerCase()
  const pairKey = normalizePairKey(pair)
  if (!exchangeKey || !pairKey) return null
  return funds.find(fund => (
    fund
    && fund.lifecycle !== 'closed'
    && String(fund.name || '').trim().toLowerCase() === exchangeKey
    && normalizePairKey(fund.pair ?? fund.productId) === pairKey
  )) || null
}
// Bumped with the gateway's ARBITRAGE_DASHBOARD_VERSION whenever the page and
// the API change together, so a stale admin build says so instead of quietly
// rendering the old table.
const DASHBOARD_VERSION = 5
const ALERT_PAGE_LIMIT = 500
const MONITOR_EVENTS = ['arbitrage:status']
// Ongoing open-alert measurements and cross-client dismiss/clear/retention/restore
// broadcast `arbitrage:status` without `arbitrage:alert`, so keep status-triggered
// alert reconciliation active while the Monitor tab is visible.
const ALERT_EVENTS = ['arbitrage:status', 'arbitrage:alert']
const alertPageUrl = (offset = 0) => offset
  ? `/api/arbitrage/alerts?limit=${ALERT_PAGE_LIMIT}&offset=${offset}`
  : `/api/arbitrage/alerts?limit=${ALERT_PAGE_LIMIT}`

const fmtPrice = (value) => Number.isFinite(value)
  ? value.toLocaleString('en-US', { maximumFractionDigits: value >= 100 ? 2 : 6 })
  : '-'
const formatHome = (value, home, options) => {
  const amount = formatUsd(value, options)
  if (!Number.isFinite(value) || home === 'USD') return amount
  return `${amount.replace(/^(-?)\$/, '$1')} ${home}`
}
const HOME_CURRENCY_PATTERN = arbitrageSection.schema.homeCurrency.pattern
const DEFAULT_HOME_CURRENCY = arbitrageSection.defaults.homeCurrency
const fmtBps = (value) => Number.isFinite(value) ? `${value > 0 ? '+' : ''}${Math.round(value).toLocaleString('en-US')} bps` : '-'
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

const SOURCE_LABELS = {
  home: 'home',
  parity: '1:1',
  venue: 'on venue',
  external: 'reference FX',
}

const SETTINGS_FIELDS = [
  { key: 'alertMinNetBps', label: 'Alert at net edge (bps, after fees)', step: 1 },
  { key: 'minAlertNotionalUsd', label: 'Minimum executable size', step: 100, inHomeCurrency: true },
  { key: 'dislocationAlertBps', label: 'Watch-only alert (bps, pairs with no round trip)', step: 10 },
  { key: 'dislocationMaxSpreadBps', label: 'Watch-only max spread (bps)', step: 10 },
  { key: 'notionalUsd', label: 'Quote routes at', step: 100, inHomeCurrency: true },
  { key: 'confirmPolls', label: 'Polls to confirm', step: 1 },
  { key: 'closeAfterPolls', label: 'Polls to close', step: 1 },
  { key: 'bookDepth', label: 'Order book depth (levels)', hint: 'Crypto.com caps depth at 50 levels.' },
  { key: 'maxAlerts', label: 'Max alerts retained' },
]

// Only treat a multi-page read as belonging to a known revision when every page
// carries the exact same valid integer token; mixed revisions (including server
// restarts like 10 -> 1) or missing tokens record null so the next status event
// forces a clean reconciliation.
const consistentRevision = (current, candidate) => (
  Number.isInteger(current) && Number.isInteger(candidate) && current === candidate
    ? current
    : null
)

async function readAlertPages(options, pageCount) {
  let alertRevision = null
  const loaded = await loadAlertPages({
    pageUrl: alertPageUrl,
    pageCount,
    requestOptions: options,
    onFirstPage: (data) => {
      alertRevision = Number.isInteger(data?.alertRevision) ? data.alertRevision : null
    },
    onPage: (data) => {
      alertRevision = data ? consistentRevision(alertRevision, data.alertRevision) : null
    },
  })
  if (!loaded.ok) return loaded
  return {
    ok: true,
    data: {
      alerts: loaded.data.items,
      alertTotal: loaded.data.total,
      loadedPages: loaded.data.loadedPages,
      alertRevision,
    },
  }
}

async function readMonitor(options) {
  const [status, snapshot] = await Promise.all([
    apiGet('/api/arbitrage/status', options),
    apiGet('/api/arbitrage/snapshot', options),
  ])
  return {
    ok: status.ok && snapshot.ok,
    error: status.error || snapshot.error,
    data: {
      status: status.data,
      snapshot: snapshot.data,
    },
  }
}

export const OpportunityCard = memo(function OpportunityCard({
  alert,
  onDismiss,
  dismissing = false,
  dismissingBulk = false,
  matchingFund = null,
  onOpenVenueSettings,
}) {
  const m = alert.current || {}
  const home = m.home ?? DEFAULT_HOME_CURRENCY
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
            <StatusBadge tone={isOpportunity ? 'opportunity' : 'dislocation'} size="compact">
              {isOpportunity ? 'Opportunity' : 'Dislocation'}
            </StatusBadge>
            <span className="text-white font-semibold">{alert.venueLabel}</span>
            {matchingFund ? (
              <Link
                to={fundDashboardPath(matchingFund)}
                className="text-blue-300 hover:text-blue-200 underline underline-offset-2 font-medium"
                title={`Open ${matchingFund.name}/${matchingFund.pair ?? matchingFund.productId} fund dashboard`}
              >
                {alert.pair}
              </Link>
            ) : (
              <span className="text-gray-300">{alert.pair}</span>
            )}
            {!open && <span className="text-xs text-gray-400">closed{alert.closeReason ? `: ${formatOperatorReason(alert.closeReason)}` : ''}</span>}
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
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {onOpenVenueSettings && alert.venue && (
            <Button
              onClick={() => onOpenVenueSettings(alert.venue)}
              variant="quiet-blue"
              size="xs"
              touchTarget="always"
              className="shrink-0"
              title={`Open venue settings for ${alert.venueLabel || alert.venue}`}
            >
              Venue settings
            </Button>
          )}
          {!alert.dismissed && (
            <Button onClick={() => onDismiss(alert.id)} aria-label={`Dismiss ${alert.venueLabel} ${alert.pair} alert${alert.openedAt ? ` opened ${formatDateTime(alert.openedAt, 'local')}` : ''}`} loading={dismissing} disabled={dismissingBulk} variant="quiet" size="xs" touchTarget="always" className="shrink-0">Dismiss</Button>
          )}
        </div>
      </div>
      <div className="mt-2 grid grid-cols-2 sm:grid-cols-4 gap-x-4 gap-y-1 text-sm">
        {isOpportunity ? (
          <>
            <div><span className="text-gray-400">Net edge </span><span className="text-green-300 font-semibold">{fmtBps(m.netBps)}</span></div>
            <div><span className="text-gray-400">Est. profit </span><span className="text-white">{formatHome(m.profitUsd, home, { decimals: 0 })}</span><span className="text-gray-400"> at {formatHome(m.notionalUsd, home, { decimals: 0 })}</span></div>
            <div><span className="text-gray-400">Profitable up to </span><span className="text-white">{formatHome(m.largestProfitableUsd, home, { decimals: 0 })}</span></div>
            <div><span className="text-gray-400">Peak </span><span className="text-white">{fmtBps(alert.peak?.netBps)} / {formatHome(alert.peak?.profitUsd, alert.peak?.home ?? DEFAULT_HOME_CURRENCY, { decimals: 0 })}</span></div>
          </>
        ) : (
          <>
            <div><span className="text-gray-400">Top-of-book edge </span><span className="text-yellow-300 font-semibold">{fmtBps(m.edgeBps ?? m.deviationBps)}</span>{m.edgeSide && <span className="text-gray-400"> ({m.edgeSide} here)</span>}</div>
            <div><span className="text-gray-400">Top of book </span><span className="text-white">{formatHome(m.topBidHome, home, { compact: 'market' })} bid / {formatHome(m.topAskHome, home, { compact: 'market' })} ask</span></div>
            <div><span className="text-gray-400">Spread </span><span className="text-white">{fmtBps(m.spreadBps)}</span></div>
            <div><span className="text-gray-400">Peak </span><span className="text-white">{fmtBps(alert.peak?.edgeBps ?? alert.peak?.deviationBps)}</span></div>
          </>
        )}
      </div>
      <div className="mt-1 text-xs text-gray-400">
        Opened {alert.openedAt ? formatDateTime(alert.openedAt, 'local') : '-'} · lasted {formatDuration(Date.parse(alert.closedAt || alert.lastSeenAt) - Date.parse(alert.openedAt), 'roundedMinutes')} · {alert.polls} polls
      </div>
    </div>
  )
})

export const VenueCard = memo(function VenueCard({ venue, status, alertBps, monitorEnabled = true, findMatchingFund, onOpenVenueSettings }) {
  const headingId = useId()
  const analysis = venue?.analysis
  const home = analysis?.home ?? DEFAULT_HOME_CURRENCY
  const topRoute = analysis?.routes?.[0]
  return (
    <Card className="min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
        <h3 id={headingId} className="text-white font-semibold">{status.label}</h3>
        <div className="text-xs text-gray-400 flex flex-wrap items-center gap-x-3 gap-y-1">
          <span>Fee {status.takerFeeBps} bps/leg</span>
          {analysis && <span>Reference {formatHome(analysis.medianImplied, home, { decimals: 0 })}</span>}
          {status.at && <span>{formatDateTime(status.at, 'local')}</span>}
          {onOpenVenueSettings && (
            <Button
              onClick={() => onOpenVenueSettings(status.id)}
              variant="quiet-blue"
              size="xs"
              touchTarget="always"
              className="shrink-0"
              title={`Open venue settings for ${status.label}`}
            >
              Venue settings
            </Button>
          )}
        </div>
      </div>
      {!status.enabled && <p className="text-sm text-gray-400">Not monitored.</p>}
      {status.enabled && !monitorEnabled && !venue && status.ok !== false && (
        <p className="text-sm text-gray-400">Monitoring is disabled.</p>
      )}
      {status.enabled && status.ok === false && (
        <StatusAlert tone="error" variant="inline" className="text-sm">
          Unavailable: {formatOperatorErrorText(status.error, { exchange: status.id }) || 'Unable to reach venue'}
        </StatusAlert>
      )}
      {status.enabled && monitorEnabled && !venue && status.ok === null && (
        <p className="text-sm text-gray-400">Waiting for the first poll.</p>
      )}
      {analysis && (
        <>
          <ScrollableTableRegion aria-labelledby={headingId}>
            <table aria-labelledby={headingId} className="w-full text-sm">
              <thead>
                <tr className="text-left text-gray-400 border-b border-gray-700">
                  <th scope="col" className="py-1 pr-3 font-normal">Pair</th>
                  <th scope="col" aria-labelledby={`${headingId}-edge`} className="py-1 pr-3 font-normal text-right whitespace-nowrap">
                    <span className="inline-flex items-center justify-end gap-0.5">
                      <span id={`${headingId}-edge`}>Exec. edge</span>
                      <InfoTooltip
                        tip="Best of: sell here and buy back on another pair, or buy here and sell on another pair. Real depth, taker fee on every leg."
                        label="Exec. edge details"
                        width="w-72"
                        className="ml-0"
                      />
                    </span>
                  </th>
                  <th scope="col" aria-labelledby={`${headingId}-ask`} className="py-1 pr-3 font-normal text-right whitespace-nowrap">
                    <span className="inline-flex items-center justify-end gap-0.5">
                      <span id={`${headingId}-ask`}>Market buy (ask)</span>
                      <InfoTooltip
                        tip="Best ask, in the pair's quote currency: what a market buy pays first"
                        label="Market buy (ask) details"
                        width="w-72"
                        className="ml-0"
                      />
                    </span>
                  </th>
                  <th scope="col" aria-labelledby={`${headingId}-bid`} className="py-1 pr-3 font-normal text-right whitespace-nowrap">
                    <span className="inline-flex items-center justify-end gap-0.5">
                      <span id={`${headingId}-bid`}>Market sell (bid)</span>
                      <InfoTooltip
                        tip="Best bid, in the pair's quote currency: what a market sell gets first"
                        label="Market sell (bid) details"
                        width="w-72"
                        className="ml-0"
                      />
                    </span>
                  </th>
                  <th scope="col" aria-labelledby={`${headingId}-spread`} className="py-1 pr-3 font-normal text-right whitespace-nowrap">
                    <span className="inline-flex items-center justify-end gap-0.5">
                      <span id={`${headingId}-spread`}>Spread</span>
                      <InfoTooltip
                        tip="(ask - bid) / mid"
                        label="Spread details"
                        className="ml-0"
                      />
                    </span>
                  </th>
                  <th scope="col" aria-labelledby={`${headingId}-size`} className="py-1 pr-3 font-normal text-right whitespace-nowrap">
                    <span className="inline-flex items-center justify-end gap-0.5">
                      <span id={`${headingId}-size`}>Size at buy / sell</span>
                      <InfoTooltip
                        tip={`Size available at the best price, in ${home}`}
                        label="Size at buy / sell details"
                        className="ml-0"
                      />
                    </span>
                  </th>
                  <th scope="col" className="py-1 font-normal">Conversion</th>
                </tr>
              </thead>
              <tbody>
                {analysis.pairs.map(p => {
                  const indicative = p.priceBasis !== 'executable'
                  const matchingFund = findMatchingFund?.(status.id, p.pair) || null
                  return (
                    <tr key={p.symbol} className={`border-b border-gray-800 ${indicative ? DARK_SURFACE_TOKENS.mutedRowSurface : ''}`}>
                      <td className="py-1 pr-3 text-white whitespace-nowrap">
                        {matchingFund ? (
                          <Link
                            to={fundDashboardPath(matchingFund)}
                            className="text-blue-300 hover:text-blue-200 underline underline-offset-2"
                            title={`Open ${matchingFund.name}/${matchingFund.pair ?? matchingFund.productId} fund dashboard`}
                          >
                            {p.pair}
                          </Link>
                        ) : p.pair}
                        {indicative && (
                          <span className="inline-flex items-center gap-0.5 ml-1.5">
                            <StatusBadge tone="muted" size="compact">
                              no round trip
                            </StatusBadge>
                            <InfoTooltip
                              tip="No on-venue conversion back to the home currency, so this pair cannot complete a round trip here."
                              label={`No round trip details for ${p.pair}`}
                              width="w-72"
                              className="ml-0"
                            />
                          </span>
                        )}
                      </td>
                      <td className={`py-1 pr-3 text-right tabular-nums whitespace-nowrap ${edgeClass(p, alertBps)}`}>
                        {fmtBps(p.edgeBps)}{p.edgeSide && Number.isFinite(p.edgeBps) && p.edgeBps > 0 ? ` ${p.edgeSide}` : ''}{p.depthLimited ? '*' : ''}
                      </td>
                      <td className="py-1 pr-3 text-right text-gray-300 tabular-nums">{fmtPrice(p.ask)}</td>
                      <td className="py-1 pr-3 text-right text-gray-300 tabular-nums">{fmtPrice(p.bid)}</td>
                      <td className={`py-1 pr-3 text-right tabular-nums ${p.spreadBps > 100 ? 'text-yellow-300' : 'text-gray-300'}`}>{fmtSpread(p.spreadBps)}</td>
                      <td className="py-1 pr-3 text-right text-gray-300 tabular-nums whitespace-nowrap">{formatHome(p.topAskHome, home, { compact: 'market' })} / {formatHome(p.topBidHome, home, { compact: 'market' })}</td>
                      <td className="py-1 text-xs text-gray-400 whitespace-nowrap">
                        {SOURCE_LABELS[p.conversionSource] || 'none'}{p.conversionPath?.length ? ` (${p.conversionPath.join(' → ')})` : ''}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </ScrollableTableRegion>
          {analysis.unconvertible?.length > 0 && (
            <p className="mt-2 text-xs text-gray-400">No on-venue conversion for {analysis.unconvertible.join(', ')}: priced from top of book at reference FX, watch only, never an opportunity.</p>
          )}
          {analysis.pairs.some(p => p.depthLimited) && (
            <p className="mt-1 text-xs text-gray-400">* The order book ran out before the quoted size.</p>
          )}
          {venue.failedBooks?.length > 0 && (
            <p className="mt-1 text-xs text-yellow-300">{plural(venue.failedBooks.length, 'order book')} failed to load this poll.</p>
          )}
          {topRoute && (
            <p className="mt-2 text-xs text-gray-300">
              Best loop: buy via {topRoute.buyPair}, sell via {topRoute.sellPair}: <span className={topRoute.atNotional.netBps > 0 ? 'text-green-300' : 'text-gray-400'}>{fmtBps(topRoute.atNotional.netBps)}</span> net at {formatHome(analysis.notionalUsd, home, { decimals: 0 })} (gross {fmtBps(topRoute.grossBps)})
            </p>
          )}
        </>
      )}
    </Card>
  )
})

const EMPTY_VALIDATION_ERRORS = {}

const SETTINGS_RULES = Object.fromEntries(
  SETTINGS_FIELDS.map(({ key }) => [key, arbitrageSection.schema[key]]),
)
const POLL_INTERVAL_RULE = {
  ...arbitrageSection.schema.pollIntervalMs,
  formatValue: formatDurationBound,
  noun: 'duration',
}
const FX_REFRESH_RULE = {
  ...arbitrageSection.schema.referenceFx.fields.refreshMs,
  formatValue: formatDurationBound,
  noun: 'duration',
}
const QUOTE_CURRENCIES_RULE = arbitrageSection.schema.quoteCurrencies
const parseQuoteCurrencies = text => [...new Set(text.toUpperCase().split(/[,\n]/).map(code => code.trim()).filter(Boolean))]

const DEFAULT_TAKER_FEE_RULE = { type: 'number', min: 0, max: 1000 }

function validateArbitrageDraft(draft, baseline) {
  if (!draft) return {}
  const activeRules = {}
  for (const [key, rule] of Object.entries(SETTINGS_RULES)) {
    if (draft[key] === '' && baseline?.[key] === '') continue
    activeRules[key] = rule
  }
  if (draft.pollIntervalMs !== undefined) activeRules.pollIntervalMs = POLL_INTERVAL_RULE
  if (draft.referenceFxEnabled) activeRules.referenceFxRefreshMs = FX_REFRESH_RULE
  const errors = validateFields(draft, activeRules)
  if (!HOME_CURRENCY_PATTERN.test(draft.homeCurrency)) {
    errors.homeCurrency = 'Enter a currency code with 2–6 uppercase letters.'
  }
  const codes = parseQuoteCurrencies(draft.quoteCurrencies)
  const { minLength, maxLength, of } = QUOTE_CURRENCIES_RULE
  if (codes.length < minLength || codes.length > maxLength) {
    errors.quoteCurrencies = `Enter ${minLength} to ${maxLength} currency codes.`
  } else if (!codes.every(code => of.pattern.test(code))) {
    errors.quoteCurrencies = 'Use currency codes with 2 to 6 letters.'
  }
  for (const [id, venue] of Object.entries(draft.venues || {})) {
    if (venue?.takerFeeBps === '' && baseline?.venues?.[id]?.takerFeeBps === '') continue
    const rule = arbitrageSection.schema.venues.fields[id]?.fields?.takerFeeBps ?? DEFAULT_TAKER_FEE_RULE
    const feeError = validateNumericField(venue?.takerFeeBps, rule)
    if (feeError) errors[`venues.${id}.takerFeeBps`] = feeError
  }
  return errors
}

// On-screen order of the settings inputs, so the save bar names the topmost error.
function firstInvalidKey(keys, draft) {
  const order = [
    'homeCurrency', ...SETTINGS_FIELDS.map(({ key }) => key), 'pollIntervalMs', 'quoteCurrencies',
    'referenceFxRefreshMs', ...Object.keys(draft?.venues || {}).map(id => `venues.${id}.takerFeeBps`),
  ]
  return order.find(key => keys.includes(key)) ?? keys[0]
}

function settingsFieldLabel(key, status) {
  const venueId = key.match(/^venues\.(.+)\.takerFeeBps$/)?.[1]
  if (venueId) return `${status?.venues?.find(v => v.id === venueId)?.label || venueId} taker fee (bps)`
  const labels = {
    homeCurrency: 'Home currency',
    pollIntervalMs: 'Poll every',
    quoteCurrencies: 'Quote currencies',
    referenceFxRefreshMs: 'Refresh Reference FX every',
  }
  // The parenthesised unit is noise in a one-line status.
  return labels[key] ?? SETTINGS_FIELDS.find(field => field.key === key)?.label.replace(/ \(.*\)$/, '') ?? key
}

function settingsDraft(config) {
  if (!config) return null
  return {
    ...Object.fromEntries(SETTINGS_FIELDS.map(({ key }) => [key, String(config[key] ?? '')])),
    homeCurrency: config.homeCurrency ?? DEFAULT_HOME_CURRENCY,
    pollIntervalMs: config.pollIntervalMs,
    quoteCurrencies: (config.quoteCurrencies ?? arbitrageSection.defaults.quoteCurrencies).join(', '),
    referenceFxEnabled: config.referenceFx?.enabled ?? arbitrageSection.defaults.referenceFx.enabled,
    referenceFxRefreshMs: config.referenceFx?.refreshMs ?? arbitrageSection.defaults.referenceFx.refreshMs,
    venues: Object.fromEntries(Object.entries(config.venues ?? {}).map(([id, venue]) => [
      id, { enabled: venue.enabled, takerFeeBps: String(venue.takerFeeBps ?? '') },
    ])),
  }
}

export default function ArbitrageDashboard({ funds = [] } = {}) {
  const connected = useRealtimeConnection()
  const notify = useNotify()
  const [activeTab, setActiveTab] = useQueryTab(ARBITRAGE_TAB_IDS, 'monitor')
  const [focusedVenueId, setFocusedVenueId] = useState(null)
  const venueFieldsetRefs = useRef(new Map())
  // Set by the Venue settings shortcut until its venue has been focused.
  const pendingVenueFocusRef = useRef(false)
  const [historyStatusFilter, setHistoryStatusFilter] = useState('closed')
  const [historyTypeFilter, setHistoryTypeFilter] = useState('all')
  const [historySearch, setHistorySearch] = useState('')
  const [historyServerAlerts, setHistoryServerAlerts] = useState(null)
  const [historyServerSnapshot, setHistoryServerSnapshot] = useState(null)
  const [historyServerTotal, setHistoryServerTotal] = useState(0)
  const [historyServerLoading, setHistoryServerLoading] = useState(false)
  const [historyServerLoadingMore, setHistoryServerLoadingMore] = useState(false)
  const [historyServerError, setHistoryServerError] = useState(null)
  const historySearchRef = useRef(null)
  const historyFetchControllerRef = useRef(null)
  const historyLoadMoreControllerRef = useRef(null)
  const [polling, setPolling] = useState(false)
  const [clearHistoryOpen, setClearHistoryOpen] = useState(false)
  const [clearHistoryError, setClearHistoryError] = useState('')
  const { isLocked, hasLock, isBusy, hasBusy, runLocked } = useMutationLocks()
  const confirmedConfig = useRef(null)
  const [configWarning, setConfigWarning] = useState(null)
  const [showDismissed, setShowDismissed] = useState(false)
  const [touched, setTouched] = useState(() => new Set())
  const [attemptedSave, setAttemptedSave] = useState(false)

  const alertPagesRef = useRef(1)
  const loadedAlertRevisionRef = useRef(null)
  const alertsReloadEpochRef = useRef(0)
  const loadMoreControllerRef = useRef(null)
  const [loadingMore, setLoadingMore] = useState(false)

  const cancelLoadMore = () => {
    alertsReloadEpochRef.current += 1
    if (loadMoreControllerRef.current) {
      loadMoreControllerRef.current.abort()
      loadMoreControllerRef.current = null
      setLoadingMore(false)
    }
  }

  const {
    data: monitorData,
    error: monitorError,
    loading: monitorLoading,
    reload: reloadMonitor,
    setData: setMonitorData,
  } = useOwnedResource(
    readMonitor,
    {
      key: `${ROOM}:monitor`,
      events: MONITOR_EVENTS,
      rooms: [ROOM],
      minIntervalMs: 2000,
      errorMessage: 'Could not load the arbitrage monitor.',
      onData: monitor => { confirmedConfig.current = monitor.status?.config },
    },
  )
  const { status, snapshot } = monitorData ?? {}

  const {
    data: alertsData,
    error: alertsError,
    loading: alertsLoading,
    reload: reloadAlerts,
    setData: setAlertsData,
  } = useOwnedResource(
    options => {
      cancelLoadMore()
      return readAlertPages(options, alertPagesRef.current)
    },
    {
      key: `${ROOM}:alerts`,
      enabled: activeTab === 'monitor',
      events: ALERT_EVENTS,
      rooms: [ROOM],
      filter: payload => (
        !Number.isInteger(payload?.alertRevision) ||
        loadedAlertRevisionRef.current === null ||
        payload.alertRevision !== loadedAlertRevisionRef.current
      ),
      minIntervalMs: 2000,
      errorMessage: 'Could not load arbitrage alerts.',
      onData: result => {
        if (result?.loadedPages) alertPagesRef.current = result.loadedPages
        loadedAlertRevisionRef.current = Number.isInteger(result?.alertRevision) ? result.alertRevision : null
      },
    },
  )
  const { alerts, alertTotal } = alertsData ?? {}

  const hasServerHistoryFilter = historyStatusFilter !== 'closed' || historyTypeFilter !== 'all'
  const hasAnyHistoryFilter = hasServerHistoryFilter || Boolean(historySearch.trim())

  const buildHistoryAlertsUrl = useCallback((offset = 0) => {
    const params = new URLSearchParams({ limit: String(ALERT_PAGE_LIMIT) })
    if (offset > 0) params.set('offset', String(offset))
    if (historyStatusFilter !== 'all') params.set('status', historyStatusFilter)
    if (historyTypeFilter !== 'all') params.set('type', historyTypeFilter)
    return `/api/arbitrage/alerts?${params.toString()}`
  }, [historyStatusFilter, historyTypeFilter])

  const historyFilterKey = hasServerHistoryFilter && activeTab === 'monitor' ? buildHistoryAlertsUrl(0) : ''
  const currentHistoryFilterRef = useRef(historyFilterKey)
  useLayoutEffect(() => { currentHistoryFilterRef.current = historyFilterKey }, [historyFilterKey])
  const fetchFilteredHistory = useCallback(async () => {
    if (!historyFilterKey || currentHistoryFilterRef.current !== historyFilterKey) return null
    historyFetchControllerRef.current?.abort()
    historyLoadMoreControllerRef.current?.abort()
    historyLoadMoreControllerRef.current = null
    setHistoryServerLoadingMore(false)
    const controller = new AbortController()
    historyFetchControllerRef.current = controller
    setHistoryServerLoading(true)
    setHistoryServerError(null)
    try {
      const result = await apiGet(buildHistoryAlertsUrl(0), { signal: controller.signal })
      if (controller.signal.aborted || historyFetchControllerRef.current !== controller) return null
      if (!result.ok || !Array.isArray(result.data?.items)) {
        setHistoryServerError(result.error || 'Could not load filtered alerts.')
        return null
      }
      const items = result.data.items
      setHistoryServerAlerts(items)
      setHistoryServerSnapshot({ key: historyFilterKey, revision: result.data.alertRevision })
      setHistoryServerTotal(result.data.total ?? items.length)
      setHistoryServerError(null)
      return result.data
    } catch (error) {
      if (error?.name !== 'AbortError' && !controller.signal.aborted && historyFetchControllerRef.current === controller) {
        setHistoryServerError(error?.message || 'Could not load filtered alerts.')
      }
      return null
    } finally {
      if (historyFetchControllerRef.current === controller) {
        historyFetchControllerRef.current = null
        setHistoryServerLoading(false)
      }
    }
  }, [historyFilterKey, buildHistoryAlertsUrl])

  useEffect(() => {
    if (!hasServerHistoryFilter || activeTab !== 'monitor') {
      historyFetchControllerRef.current?.abort()
      historyFetchControllerRef.current = null
      historyLoadMoreControllerRef.current?.abort()
      historyLoadMoreControllerRef.current = null
      if (!hasServerHistoryFilter) {
        setHistoryServerAlerts(null)
        setHistoryServerSnapshot(null)
        setHistoryServerTotal(0)
        setHistoryServerError(null)
      }
      setHistoryServerLoading(false)
      setHistoryServerLoadingMore(false)
      return undefined
    }
    fetchFilteredHistory()
    return () => {
      historyFetchControllerRef.current?.abort()
      historyLoadMoreControllerRef.current?.abort()
    }
  }, [hasServerHistoryFilter, activeTab, fetchFilteredHistory])

  useEffect(() => {
    if (activeTab !== 'monitor') cancelLoadMore()
  }, [activeTab])
  useEffect(() => () => {
    loadMoreControllerRef.current?.abort()
    loadMoreControllerRef.current = null
    historyFetchControllerRef.current?.abort()
    historyLoadMoreControllerRef.current?.abort()
  }, [])

  const loadError = monitorError || (activeTab === 'monitor' ? alertsError : null)
  const refreshFilteredRef = useRef(fetchFilteredHistory)
  useLayoutEffect(() => { refreshFilteredRef.current = fetchFilteredHistory }, [fetchFilteredHistory])
  const refreshAll = useCallback(() => Promise.all([
    reloadMonitor(),
    reloadAlerts(),
    refreshFilteredRef.current(),
  ]), [reloadMonitor, reloadAlerts])
  const historyFilterCurrent = historyServerSnapshot?.key === historyFilterKey
  const historyMutationBlocked = hasServerHistoryFilter && (!historyFilterCurrent || historyServerLoading || historyServerLoadingMore || Boolean(historyServerError))
  const retryLoad = () => Promise.all([
    monitorError ? reloadMonitor() : Promise.resolve(null),
    alertsError && activeTab === 'monitor' ? reloadAlerts() : Promise.resolve(null),
  ])

  const loadMoreFilteredHistory = async () => {
    if (historyMutationBlocked || historyLoadMoreControllerRef.current || !historyServerAlerts) return
    const controller = new AbortController()
    historyLoadMoreControllerRef.current = controller
    setHistoryServerLoadingMore(true)
    try {
      const result = await apiGet(buildHistoryAlertsUrl(historyServerAlerts.length), { signal: controller.signal })
      if (controller.signal.aborted || historyLoadMoreControllerRef.current !== controller) return
      if (!result.ok || !Array.isArray(result.data?.items)) {
        notify('error', describeMutationFailure(result, 'Could not load more alerts'))
        return
      }
      if ((Number.isInteger(historyServerSnapshot?.revision) || Number.isInteger(result.data.alertRevision))
        && historyServerSnapshot?.revision !== result.data.alertRevision) {
        await fetchFilteredHistory()
        return
      }
      const items = result.data.items
      setHistoryServerAlerts(prev => {
        const merged = new Map()
        for (const alert of (prev || [])) merged.set(alert.id, alert)
        for (const alert of items) merged.set(alert.id, alert)
        const next = [...merged.values()]
        setHistoryServerTotal(result.data?.total ?? next.length)
        return next
      })
    } catch (error) {
      if (error?.name !== 'AbortError' && !controller.signal.aborted && historyLoadMoreControllerRef.current === controller) {
        notify('error', formatOperatorErrorText(error?.message || 'Could not load more alerts'))
      }
    } finally {
      if (historyLoadMoreControllerRef.current === controller) {
        historyLoadMoreControllerRef.current = null
        setHistoryServerLoadingMore(false)
      }
    }
  }

  const loadMoreAlerts = async () => {
    if (loadMoreControllerRef.current || !alerts) return
    const controller = new AbortController()
    loadMoreControllerRef.current = controller
    const epoch = alertsReloadEpochRef.current
    setLoadingMore(true)
    try {
      const result = await apiGet(alertPageUrl(alerts.length), { signal: controller.signal, throwIfAborted: true })
      if (controller.signal.aborted || loadMoreControllerRef.current !== controller || alertsReloadEpochRef.current !== epoch) return
      if (!result.ok) {
        notify('error', describeMutationFailure(result, 'Could not load more alerts'))
        return
      }
      const items = Array.isArray(result.data?.items) ? result.data.items : []
      setAlertsData(prev => {
        const merged = new Map()
        for (const alert of (prev?.alerts || [])) merged.set(alert.id, alert)
        for (const alert of items) merged.set(alert.id, alert)
        return {
          alerts: [...merged.values()],
          alertTotal: result.data?.total ?? merged.size,
        }
      })
      if (items.length > 0) alertPagesRef.current += 1
      loadedAlertRevisionRef.current = consistentRevision(loadedAlertRevisionRef.current, result.data?.alertRevision)
    } catch (error) {
      if (error?.name !== 'AbortError') {
        notify('error', formatOperatorErrorText(error?.message || 'Could not load more alerts'))
      }
    } finally {
      if (loadMoreControllerRef.current === controller) {
        loadMoreControllerRef.current = null
        setLoadingMore(false)
      }
    }
  }

  const config = status?.config
  const saveConfig = async updates => runLocked('config', async () => {
    setConfigWarning(null)
    const result = await apiPut('/api/arbitrage/config', updates)
    const confirmed = result.ok && result.data?.config
    if (!confirmed) throw new Error(describeMutationFailure(result, 'Could not save settings'))
    setConfigWarning(result.data.warning || null)
    confirmedConfig.current = confirmed
    setMonitorData(prev => ({ ...prev, status: { ...prev?.status, config: confirmed } }))
    await reloadMonitor()
    return confirmedConfig.current ?? confirmed
  }, {
    onLocked: () => { throw new Error('Configuration is already being saved.') },
  })

  const { run: toggleEnabled, busy: toggling } = useServiceAction(async () => {
    if (isLocked('config')) return
    try {
      await saveConfig({ enabled: !config.enabled })
    } catch (error) {
      notify('error', formatOperatorErrorText(error?.message || 'Could not save settings'))
    }
  })

  const handlePoll = async () => {
    setPolling(true)
    try {
      const result = await apiPost('/api/arbitrage/poll')
      if (!result.ok) notify('error', describeMutationFailure(result, 'Poll failed'))
      await refreshAll()
    } finally {
      setPolling(false)
    }
  }

  const handleDismiss = useCallback((id) => {
    if (isLocked('dismiss-watch-only') || isLocked('dismiss-filtered')) return
    return runLocked(`dismiss:${id}`, async () => {
    const result = await apiPost(`/api/arbitrage/dismiss/${encodeURIComponent(id)}`)
    if (!result.ok) notify('error', describeMutationFailure(result, 'Could not dismiss'))
    await refreshAll()
  })
  }, [runLocked, notify, refreshAll, isLocked])

  const handleDismissAllWatchOnly = () => {
    if (hasLock(key => key.startsWith('dismiss:') || key === 'dismiss-filtered')) return
    return runLocked('dismiss-watch-only', async () => {
    const ids = openDislocations.map(a => a.id)
    if (ids.length === 0) return
    const result = await apiPost('/api/arbitrage/dismiss-all', { ids })
    if (!result.ok) {
      notify('error', describeMutationFailure(result, 'Could not dismiss watch-only alerts'))
      return
    }
    await refreshAll()
    })
  }

  const handleDismissFilteredHistory = () => {
    if (historyMutationBlocked || hasLock(key => key.startsWith('dismiss:') || key === 'dismiss-watch-only')) return
    return runLocked('dismiss-filtered', async () => {
    const ids = filteredHistory.filter(a => !a.dismissed).map(a => a.id)
    if (ids.length === 0) return
    const result = await apiPost('/api/arbitrage/dismiss-all', { ids })
    if (!result.ok) {
      notify('error', describeMutationFailure(result, 'Could not dismiss filtered alerts'))
      return
    }
    await refreshAll()
    })
  }

  const handleOpenVenueSettings = useCallback((venueId) => {
    setFocusedVenueId(venueId || null)
    pendingVenueFocusRef.current = true
    setActiveTab('settings')
  }, [setActiveTab])

  const handleResetHistoryFilters = () => {
    setHistoryStatusFilter('closed')
    setHistoryTypeFilter('all')
    setHistorySearch('')
    // The pressed button goes away with the filters, so move focus to a field that stays.
    historySearchRef.current?.focus()
  }

  const findMatchingFund = useCallback(
    (venueId, pair) => findActiveMatchingFund(funds, venueId, pair),
    [funds],
  )

  const handleClearHistory = () => runLocked('clear-history', async () => {
    setClearHistoryError('')
    const result = await apiDelete('/api/arbitrage/alerts')
    if (!result.ok) {
      const message = describeMutationFailure(result, 'Could not clear history')
      setClearHistoryError(message)
      return
    }
    alertPagesRef.current = 1
    setClearHistoryOpen(false)
    await refreshAll()
  })

  const saveSettings = async (draft, baseline) => {
    const errors = validateArbitrageDraft(draft, baseline)
    if (Object.keys(errors).length) return
    const updates = {}
    for (const { key } of SETTINGS_FIELDS) {
      if (draft[key] !== baseline[key]) updates[key] = parseStrictNumber(draft[key])
    }
    if (draft.homeCurrency !== baseline.homeCurrency) updates.homeCurrency = draft.homeCurrency
    if (draft.pollIntervalMs !== baseline.pollIntervalMs) {
      updates.pollIntervalMs = Math.round(parseStrictNumber(draft.pollIntervalMs))
    }
    const codes = parseQuoteCurrencies(draft.quoteCurrencies)
    if (codes.join(', ') !== parseQuoteCurrencies(baseline.quoteCurrencies).join(', ')) {
      updates.quoteCurrencies = codes
    }
    const referenceFx = {}
    if (draft.referenceFxEnabled !== baseline.referenceFxEnabled) referenceFx.enabled = draft.referenceFxEnabled
    if (draft.referenceFxEnabled && draft.referenceFxRefreshMs !== baseline.referenceFxRefreshMs) {
      referenceFx.refreshMs = parseStrictNumber(draft.referenceFxRefreshMs)
    }
    if (Object.keys(referenceFx).length) updates.referenceFx = referenceFx
    const venues = {}
    for (const [id, venue] of Object.entries(draft.venues)) {
      const saved = baseline.venues[id]
      const patch = {}
      if (venue.enabled !== saved.enabled) patch.enabled = venue.enabled
      if (venue.takerFeeBps !== saved.takerFeeBps) patch.takerFeeBps = parseStrictNumber(venue.takerFeeBps)
      if (Object.keys(patch).length) venues[id] = patch
    }
    if (Object.keys(venues).length) updates.venues = venues
    if (Object.keys(updates).length) {
      const saved = settingsDraft(await saveConfig(updates))
      setTouched(new Set())
      setAttemptedSave(false)
      return saved
    }
    return baseline
  }

  const savedSettings = useMemo(() => settingsDraft(config), [config])
  const { draft, baseline, dirty, saving, setField, reset, submit } = useDraftConfig({ saved: savedSettings, save: saveSettings })

  // The venue rows come from the draft, which can arrive after the tab opens.
  useEffect(() => {
    if (activeTab !== 'settings' || !focusedVenueId || !pendingVenueFocusRef.current) return
    const node = venueFieldsetRefs.current.get(focusedVenueId)
    if (!node) return
    node.scrollIntoView?.({ block: 'center', behavior: 'smooth' })
    const focusTarget = node.querySelector('input[type="text"], input[type="checkbox"]') || node
    focusTarget.focus?.()
    pendingVenueFocusRef.current = false
  }, [activeTab, focusedVenueId, draft?.venues])

  // Leaving the settings tab, by any route, drops the highlight and any unmet focus.
  useEffect(() => {
    if (activeTab !== 'settings') return undefined
    return () => {
      pendingVenueFocusRef.current = false
      setFocusedVenueId(null)
    }
  }, [activeTab])
  const allValidationErrors = useMemo(
    () => (activeTab === 'settings' ? validateArbitrageDraft(draft, baseline) : EMPTY_VALIDATION_ERRORS),
    [activeTab, draft, baseline],
  )
  const settingsHome = draft && !allValidationErrors.homeCurrency ? draft.homeCurrency : baseline?.homeCurrency
  const settingsUnit = !settingsHome || settingsHome === 'USD' ? '$' : settingsHome
  const validationErrors = useMemo(() => {
    if (activeTab !== 'settings') return EMPTY_VALIDATION_ERRORS
    const entries = Object.entries(allValidationErrors)
    if (entries.length === 0) return EMPTY_VALIDATION_ERRORS
    return Object.fromEntries(
      entries.filter(([key]) => (
        key === 'pollIntervalMs' || key === 'referenceFxRefreshMs' || attemptedSave || touched.has(key)
      )),
    )
  }, [activeTab, allValidationErrors, attemptedSave, touched])
  const visibleErrorKeys = Object.keys(validationErrors)
  const hasVisibleErrors = visibleErrorKeys.length > 0
  const markTouched = key => {
    setTouched(prev => (prev.has(key) ? prev : new Set(prev).add(key)))
  }
  const clearTouchedIfValid = (key, nextDraft) => {
    setTouched(prev => {
      if (!prev.has(key)) return prev
      if (validateArbitrageDraft(nextDraft, baseline)[key]) return prev
      const next = new Set(prev)
      next.delete(key)
      return next
    })
  }
  const handleSaveSettings = () => {
    setAttemptedSave(true)
    if (Object.keys(allValidationErrors).length) return
    return submit()
  }
  const handleDiscardSettings = () => {
    reset()
    setTouched(new Set())
    setAttemptedSave(false)
  }
  const editSetting = (key, value) => {
    setField(key, value)
    if (draft) clearTouchedIfValid(key, { ...draft, [key]: value })
  }
  const editVenue = (id, key, value) => {
    setField('venues', venues => ({ ...venues, [id]: { ...venues[id], [key]: value } }))
    if (draft && key === 'takerFeeBps') {
      clearTouchedIfValid(`venues.${id}.takerFeeBps`, {
        ...draft,
        venues: { ...draft.venues, [id]: { ...draft.venues[id], [key]: value } },
      })
    }
  }

  // Dismissed alerts drop out of both lists; one collapsed toggle brings them back.
  const { openOpportunities, openDislocations, history, dismissed, hasClearableHistory } = useMemo(() => {
    const openOpportunities = [], openDislocations = [], history = [], dismissed = []
    let dismissedClosedCount = 0
    for (const alert of alerts || []) {
      if (alert.dismissed) {
        dismissed.push(alert)
        if (alert.status !== 'open') dismissedClosedCount += 1
      } else if (alert.status === 'open') {
        if (alert.type === 'opportunity') openOpportunities.push(alert)
        else if (alert.type === 'dislocation') openDislocations.push(alert)
      } else history.push(alert)
    }
    return { openOpportunities, openDislocations, history, dismissed, hasClearableHistory: history.length + dismissedClosedCount > 0 }
  }, [alerts])
  const historyBase = useMemo(() => hasServerHistoryFilter
    ? (historyFilterCurrent ? (historyServerAlerts || []).filter(a => !a.dismissed) : [])
    : history, [hasServerHistoryFilter, historyFilterCurrent, historyServerAlerts, history])
  const normalizedHistorySearch = historySearch.trim().toLowerCase()
  const filteredHistory = useMemo(() => {
    if (!normalizedHistorySearch) return historyBase
    return historyBase.filter(alert => [
      alert.venue,
      alert.venueLabel,
      alert.pair,
      alert.current?.buyPair,
      alert.current?.sellPair,
    ].some(value => typeof value === 'string' && value.toLowerCase().includes(normalizedHistorySearch)))
  }, [historyBase, normalizedHistorySearch])
  const historyListLoaded = hasServerHistoryFilter ? historyFilterCurrent && historyServerAlerts !== null : Boolean(alerts)
  const historyListTotal = hasServerHistoryFilter ? historyServerTotal : (alertTotal ?? 0)
  const historyListRawCount = hasServerHistoryFilter ? (historyServerAlerts?.length ?? 0) : (alerts?.length ?? 0)
  const renderOpportunityCard = useCallback(a => (
    <OpportunityCard alert={a} onDismiss={handleDismiss} dismissing={isBusy(`dismiss:${a.id}`)} dismissingBulk={isBusy('dismiss-filtered') || isBusy('dismiss-watch-only')} matchingFund={findMatchingFund(a.venue, a.pair)} onOpenVenueSettings={handleOpenVenueSettings} />
  ), [handleDismiss, isBusy, findMatchingFund, handleOpenVenueSettings])
  const renderHistoryCard = useCallback(a => (
    <OpportunityCard alert={a} onDismiss={handleDismiss} dismissing={isBusy(`dismiss:${a.id}`)} dismissingBulk={isBusy('dismiss-filtered') || isBusy('dismiss-watch-only') || historyMutationBlocked} matchingFund={findMatchingFund(a.venue, a.pair)} onOpenVenueSettings={handleOpenVenueSettings} />
  ), [handleDismiss, isBusy, historyMutationBlocked, findMatchingFund, handleOpenVenueSettings])
  const enabled = Boolean(config?.enabled)
  const openOpportunityCount = activeTab === 'monitor' && alerts
    ? openOpportunities.length
    : (status?.openOpportunities ?? (alerts ? openOpportunities.length : 0))
  const arbitrageTabs = [
    {
      id: 'monitor',
      label: 'Monitor',
      badge: openOpportunityCount > 0
        ? {
          count: openOpportunityCount,
          tone: 'info',
          ariaLabel: plural(openOpportunityCount, 'open opportunity', 'open opportunities'),
        }
        : null,
    },
    {
      id: 'settings',
      label: 'Settings',
      badge: dirty
        ? { label: 'Modified', tone: 'warning', ariaLabel: 'Unsaved settings changes' }
        : null,
    },
  ]

  return (
    <div className="space-y-6">
      <PageHeader
        title="Arbitrage Monitor"
        description="Same-exchange BTC price slippage across currency pairs, from public order books. Alerts only: nothing here places orders."
      />

      {status?.dashboardVersion > DASHBOARD_VERSION && (
        <StatusAlert tone="warning" className="text-sm">
          This page is older than the gateway. Reload the page to pick up the latest version; if this persists, the admin UI needs to be updated.
        </StatusAlert>
      )}

      {configWarning && <StatusAlert tone="warning" variant="inline">{configWarning}</StatusAlert>}

      {loadError && (
        <RetryBanner variant="inline" className="justify-between" message={loadError} onRetry={retryLoad} touchTarget="always" size="compact" />
      )}

      <PanelErrorBoundary title="Arbitrage status" compact onRetry={reloadMonitor}>
        <Card>
          <ServiceStatusBar
            serviceState={!status ? (monitorError ? 'stopped' : 'loading') : status.running ? 'running' : 'stopped'}
            serviceLabel={!status ? (monitorError ? 'Unavailable' : 'Loading') : !enabled ? 'Disabled' : status.running ? 'Monitoring' : 'Stopped'}
            connectionState={connected ? 'live' : 'offline'}
            actionsClassName="ml-auto"
            actions={<>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  onClick={handlePoll}
                  disabled={!enabled}
                  loading={polling}
                  title={enabled ? undefined : 'Enable the monitor first'}
                  aria-describedby={!enabled ? 'arbitrage-poll-now-hint' : undefined}
                  variant="primary"
                  size="compact"
                  touchTarget="always"
                >
                  Poll now
                </Button>
                {!enabled && (
                  <span id="arbitrage-poll-now-hint" className="text-xs text-gray-400">
                    Enable the monitor first
                  </span>
                )}
              </div>
              <Button onClick={toggleEnabled} disabled={!toggling && (!config || isBusy('config') || saving)} loading={toggling} variant={enabled ? 'warning' : 'success'} size="compact" touchTarget="always">
                {enabled ? 'Disable monitor' : 'Enable monitor'}
              </Button>
            </>}
          >
            {status ? (
              <div className="text-sm text-gray-400 flex flex-wrap gap-x-4">
                <span>Polls: {status.pollCount}</span>
                <span>Last poll: {status.lastPollAt ? formatDateTime(status.lastPollAt, 'local') : '-'}</span>
                <span>Open opportunities: <span className={status.openOpportunities ? 'text-green-300 font-semibold' : ''}>{status.openOpportunities}</span></span>
                {status.referenceFx?.enabled && <span>Reference FX: {status.referenceFx.error ? `unavailable (${formatOperatorErrorText(status.referenceFx.error)})` : status.referenceFx.fetchedAt ? formatDateTime(status.referenceFx.fetchedAt, 'local') : '-'}</span>}
              </div>
            ) : !monitorError ? (
              <div aria-hidden="true" className="flex flex-wrap items-center gap-3">
                <div className="h-4 w-16 rounded-full bg-gray-700/80 motion-safe:animate-pulse" />
                <div className="h-4 w-20 rounded-full bg-gray-700/80 motion-safe:animate-pulse" />
                <div className="h-4 w-28 rounded-full bg-gray-700/80 motion-safe:animate-pulse" />
                <div className="h-4 w-24 rounded-full bg-gray-700/80 motion-safe:animate-pulse" />
              </div>
            ) : null}
          </ServiceStatusBar>
        </Card>
      </PanelErrorBoundary>

      <WorkspaceTabs
        label="Arbitrage sections"
        idPrefix="arbitrage-tab"
        tabs={arbitrageTabs}
        activeTab={activeTab}
        onChange={setActiveTab}
      />

      {activeTab === 'monitor' && (
        <div
          id="arbitrage-tab-panel-monitor"
          role="tabpanel"
          aria-labelledby="arbitrage-tab-monitor"
          className="space-y-6"
        >
          <PanelErrorBoundary title="Open opportunities" resetKeys={[activeTab]} onRetry={reloadAlerts}>
            <section className="space-y-3">
              <h2 className="text-lg font-semibold text-white">Open opportunities</h2>
              {!alerts && !alertsError && <LoadingState variant="card" message="Loading open opportunities..." />}
              {alerts && openOpportunities.length === 0 && (
                status && !enabled ? (
                  <Card>
                    <EmptyState
                      title="Monitor is disabled"
                      description="Enable the monitor to start polling public order books for cross-pair opportunities."
                      actionLabel="Enable monitor"
                      actionVariant="success"
                      actionDisabled={!toggling && (!config || isBusy('config') || saving)}
                      onAction={toggleEnabled}
                    />
                  </Card>
                ) : (
                  <p className="text-sm text-gray-400">No executable cross-pair opportunities right now.</p>
                )
              )}
              <VirtualizedList items={openOpportunities} renderItem={renderOpportunityCard} ariaLabel="Open opportunities" />
            </section>
          </PanelErrorBoundary>

          <section className="space-y-3">
            <h2 className="text-lg font-semibold text-white">Venues</h2>
            {!status && !monitorError ? (
              <div role="status" className="grid grid-cols-1 xl:grid-cols-2 gap-4">
                <span className="sr-only">Loading venues...</span>
                {Array.from({ length: 4 }, (_, index) => (
                  <div key={index} aria-hidden="true" className="bg-gray-800 rounded-lg p-4 border border-gray-700 space-y-4">
                    <div className="flex items-center justify-between gap-2">
                      <div className="h-4 w-28 rounded-sm bg-gray-700/80 motion-safe:animate-pulse" />
                      <div className="h-3 w-20 rounded-sm bg-gray-700/70 motion-safe:animate-pulse" />
                    </div>
                    <div className="space-y-2.5">
                      <div className="h-3.5 w-full rounded-sm bg-gray-700/70 motion-safe:animate-pulse" />
                      <div className="h-3.5 w-5/6 rounded-sm bg-gray-700/60 motion-safe:animate-pulse" />
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
                {(status?.venues || []).map(v => (
                  <PanelErrorBoundary
                    key={v.id}
                    title={`${v.label || v.id} venue`}
                    compact
                    resetKeys={[v.id, activeTab]}
                    onRetry={reloadMonitor}
                  >
                    <VenueCard
                      status={v}
                      venue={snapshot?.venues?.[v.id]}
                      alertBps={config?.alertMinNetBps ?? 50}
                      monitorEnabled={enabled}
                      findMatchingFund={findMatchingFund}
                      onOpenVenueSettings={handleOpenVenueSettings}
                    />
                  </PanelErrorBoundary>
                ))}
              </div>
            )}
          </section>

          {openDislocations.length > 0 && (
            <PanelErrorBoundary title="Watch-only dislocations" resetKeys={[activeTab]} onRetry={reloadAlerts}>
              <section className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold text-gray-300">Watch only ({openDislocations.length})</h2>
                  <Button
                    onClick={handleDismissAllWatchOnly}
                    loading={isBusy('dismiss-watch-only')}
                    disabled={hasBusy(key => key.startsWith('dismiss:') || key === 'dismiss-filtered')}
                    variant="quiet"
                    size="xs"
                    touchTarget="always"
                    className="shrink-0"
                  >
                    Dismiss all watch-only
                  </Button>
                </div>
                <p className="text-xs text-gray-400">Pairs with no round trip on their exchange whose book is still tight. Informational, not actionable.</p>
                <VirtualizedList items={openDislocations} renderItem={renderOpportunityCard} ariaLabel="Watch-only dislocations" />
              </section>
            </PanelErrorBoundary>
          )}

          {clearHistoryOpen && (
            <ConfirmDialog
              title="Clear Alert History"
              description="Permanently remove historical arbitrage alerts? Open alerts will remain."
              confirmLabel="Clear History"
              busyLabel="Clearing…"
              touchTarget="always"
              busy={isBusy('clear-history')}
              error={clearHistoryError}
              onConfirm={handleClearHistory}
              onClose={() => setClearHistoryOpen(false)}
            />
          )}
          <PanelErrorBoundary title="Alert history" resetKeys={[activeTab, historyStatusFilter, historyTypeFilter]} onRetry={hasServerHistoryFilter ? fetchFilteredHistory : reloadAlerts}>
            <section className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-lg font-semibold text-white">History</h2>
                <div className="flex flex-wrap items-center gap-2">
                  <FormInput
                    ref={historySearchRef}
                    label="Filter history by venue or pair"
                    labelClassName="sr-only"
                    type="text"
                    value={historySearch}
                    onChange={setHistorySearch}
                    placeholder="Filter venue or pair..."
                    className="w-full sm:w-48"
                  />
                  <FormSelect
                    label="History type filter"
                    labelClassName="sr-only"
                    layout="inline"
                    value={historyTypeFilter}
                    onChange={setHistoryTypeFilter}
                    options={[
                      { value: 'all', label: 'All types' },
                      { value: 'opportunity', label: 'Opportunities' },
                      { value: 'dislocation', label: 'Watch-only' },
                    ]}
                  />
                  <FormSelect
                    label="History status filter"
                    labelClassName="sr-only"
                    layout="inline"
                    value={historyStatusFilter}
                    onChange={setHistoryStatusFilter}
                    options={[
                      { value: 'closed', label: 'Closed' },
                      { value: 'all', label: 'All statuses' },
                      { value: 'open', label: 'Open' },
                    ]}
                  />
                  {hasAnyHistoryFilter && (
                    <Button
                      onClick={handleResetHistoryFilters}
                      variant="quiet"
                      size="xs"
                      touchTarget="always"
                      className="shrink-0"
                    >
                      Reset filters
                    </Button>
                  )}
                  {filteredHistory.length > 0 && (
                    <Button
                      onClick={handleDismissFilteredHistory}
                      loading={isBusy('dismiss-filtered')}
                      disabled={historyMutationBlocked || hasBusy(key => key.startsWith('dismiss:') || key === 'dismiss-watch-only')}
                      variant="quiet"
                      size="xs"
                      touchTarget="always"
                      className="shrink-0"
                    >
                      {hasAnyHistoryFilter
                        ? 'Dismiss filtered'
                        : historyListTotal > historyListRawCount ? 'Dismiss loaded closed' : 'Dismiss all closed'} ({filteredHistory.length})
                    </Button>
                  )}
                  {hasClearableHistory && (
                    <Button onClick={() => { setClearHistoryError(''); setClearHistoryOpen(true) }} disabled={isBusy('clear-history')} variant="quiet-danger" size="xs" touchTarget="always">Clear history</Button>
                  )}
                </div>
              </div>
              {hasServerHistoryFilter && historyServerError && (
                <RetryBanner
                  variant="inline"
                  className="justify-between"
                  message={historyServerError}
                  onRetry={fetchFilteredHistory}
                  retrying={historyServerLoading}
                  touchTarget="always"
                  size="compact"
                />
              )}
              {!historyListLoaded && !(hasServerHistoryFilter ? historyServerError : alertsError) && (
                <LoadingState variant="list" rows={2} message="Loading alert history..." />
              )}
              {historyListLoaded && filteredHistory.length === 0 && (
                hasAnyHistoryFilter ? (
                  <div className="flex flex-wrap items-center gap-3 text-sm text-gray-400">
                    <span>No matching alerts.</span>
                    <Button onClick={handleResetHistoryFilters} variant="quiet" size="xs" touchTarget="always">
                      Reset filters
                    </Button>
                  </div>
                ) : (
                  <p className="text-sm text-gray-400">No closed alerts yet.</p>
                )
              )}
              <VirtualizedList items={filteredHistory} renderItem={renderHistoryCard} ariaLabel="Alert history" />
              {historyListLoaded && historyListTotal > historyListRawCount && (
                <div className="flex flex-wrap items-center gap-3">
                  <span className="text-sm text-gray-400">Showing {historyListRawCount} of {historyListTotal} alerts</span>
                  <Button
                    variant="quiet"
                    size="xs"
                    touchTarget="always"
                    loading={hasServerHistoryFilter ? (historyServerLoadingMore || historyServerLoading) : (loadingMore || alertsLoading)}
                    onClick={() => {
                      if (hasServerHistoryFilter) {
                        if (historyServerError) fetchFilteredHistory()
                        else loadMoreFilteredHistory()
                      } else {
                        if (alertsError) reloadAlerts()
                        else loadMoreAlerts()
                      }
                    }}
                  >
                    Load more
                  </Button>
                </div>
              )}
            </section>
          </PanelErrorBoundary>

          {dismissed.length > 0 && (
            <PanelErrorBoundary title="Dismissed alerts" compact resetKeys={[activeTab, showDismissed]} onRetry={reloadAlerts}>
              <section className="space-y-3">
                <Button onClick={() => setShowDismissed(v => !v)} aria-expanded={showDismissed} variant="quiet" size="xs" touchTarget="always">
                  {showDismissed ? 'Hide' : 'Show'} {plural(dismissed.length, 'dismissed alert')}
                </Button>
                {showDismissed && <VirtualizedList items={dismissed} renderItem={renderOpportunityCard} ariaLabel="Dismissed alerts" />}
              </section>
            </PanelErrorBoundary>
          )}
        </div>
      )}

      {activeTab === 'settings' && (
        <div
          id="arbitrage-tab-panel-settings"
          role="tabpanel"
          aria-labelledby="arbitrage-tab-settings"
          className="space-y-6"
        >
          {(draft || !status) && (
            <PanelErrorBoundary title="Alert settings" resetKeys={[activeTab]} onRetry={reloadMonitor}>
              <Card as="section" border={dirty ? 'border-amber-500/60' : 'border-gray-700'}>
                <div className="flex flex-wrap items-center gap-2 mb-4">
                  <h2 className="text-lg font-semibold text-white">Alert settings</h2>
                  {dirty && (
                    <StatusBadge tone="warning" appearance="soft" size="pill">
                      Modified
                    </StatusBadge>
                  )}
                </div>
                {draft ? (
                  <>
                    <fieldset disabled={isBusy('config') || saving} className="min-w-0 space-y-4">
                      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                        <FormInput label="Home currency" type="text" autoCapitalize="characters" value={draft.homeCurrency}
                          error={validationErrors.homeCurrency}
                          onChange={value => editSetting('homeCurrency', value.toUpperCase())}
                          onBlur={() => markTouched('homeCurrency')} />
                        {SETTINGS_FIELDS.map(({ key, label, hint, inHomeCurrency }) => (
                          <FormInput key={key} label={inHomeCurrency ? `${label} (${settingsUnit})` : label}
                            hint={hint} type="text" inputMode="decimal" value={draft[key]}
                            error={validationErrors[key]}
                            onChange={value => editSetting(key, value)}
                            onBlur={() => markTouched(key)} />
                        ))}
                        <DurationInput
                          label="Poll every"
                          value={draft.pollIntervalMs}
                          error={validationErrors.pollIntervalMs}
                          onChange={value => setField('pollIntervalMs', value)}
                        />
                        <FormInput label="Quote currencies" multiline rows={4} value={draft.quoteCurrencies}
                          hint="Separate currency codes with commas or new lines."
                          error={validationErrors.quoteCurrencies}
                          onChange={value => editSetting('quoteCurrencies', value)}
                          onBlur={() => markTouched('quoteCurrencies')} />
                        <FormFieldset legend="Reference FX" className="space-y-2">
                          <ToggleSwitch label="Enable Reference FX" checked={draft.referenceFxEnabled}
                            onChange={value => setField('referenceFxEnabled', value)} />
                          {draft.referenceFxEnabled && (
                            <DurationInput label="Refresh Reference FX every" value={draft.referenceFxRefreshMs}
                              error={validationErrors.referenceFxRefreshMs}
                              onChange={value => setField('referenceFxRefreshMs', value)} />
                          )}
                        </FormFieldset>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                        {Object.entries(draft.venues || {}).map(([id, v]) => {
                          const venueLabel = status?.venues?.find(s => s.id === id)?.label || id
                          const isFocused = focusedVenueId === id
                          return (
                            <div
                              key={id}
                              ref={node => {
                                if (node) venueFieldsetRefs.current.set(id, node)
                                else venueFieldsetRefs.current.delete(id)
                              }}
                              tabIndex={-1}
                              data-venue-settings={id}
                              className={isFocused ? 'rounded-sm ring-2 ring-blue-500/70' : ''}
                            >
                              <FormFieldset
                                variant="card"
                                padding="p-2"
                                legend={venueLabel}
                                className="bg-gray-900/50 border-gray-700/60 text-sm text-gray-300 space-y-1"
                                legendClassName="text-white"
                              >
                                <FormCheckbox
                                  label="Enabled"
                                  labelClassName="text-white"
                                  checked={Boolean(v.enabled)}
                                  onChange={checked => editVenue(id, 'enabled', checked)}
                                />
                                <FormInput label="Taker fee (bps)" type="text" inputMode="decimal" value={v.takerFeeBps}
                                  error={validationErrors[`venues.${id}.takerFeeBps`]}
                                  onChange={value => editVenue(id, 'takerFeeBps', value)}
                                  onBlur={() => markTouched(`venues.${id}.takerFeeBps`)}
                                  className="grid grid-cols-[1fr_5rem] items-center gap-x-2 gap-y-1 [&>div]:col-span-2" />
                              </FormFieldset>
                            </div>
                          )
                        })}
                      </div>
                      <p className="text-xs text-gray-400">Net edges subtract the taker fee on every leg (FX, buy, sell). Set your own fee tier so alerts match what you would pay. Kraken is read from public data only; it is not a trading venue here.</p>
                    </fieldset>
                  </>
                ) : monitorError ? (
                  <RetryBanner
                    variant="inline"
                    className="justify-between"
                    message={`Could not load alert settings: ${monitorError}`}
                    onRetry={reloadMonitor}
                    retrying={monitorLoading}
                    touchTarget="always"
                    size="compact"
                  />
                ) : (
                  <div role="status" className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                    <span className="sr-only">Loading alert settings...</span>
                    {Array.from({ length: SETTINGS_FIELDS.length + 4 }, (_, index) => (
                      <div key={index} aria-hidden="true" className="space-y-2">
                        <div className="h-3 w-32 rounded-sm bg-gray-700/80 motion-safe:animate-pulse" />
                        <div className="h-9 w-full rounded-sm bg-gray-700/60 border border-gray-700 motion-safe:animate-pulse" />
                      </div>
                    ))}
                  </div>
                )}
              </Card>
            </PanelErrorBoundary>
          )}
          {activeTab === 'settings' && draft && (
            <StickySaveBar
              dirty={dirty}
              saving={saving}
              disabled={isBusy('config')}
              saveDisabled={hasVisibleErrors}
              statusMessage={hasVisibleErrors
                ? `Fix ${plural(visibleErrorKeys.length, 'field')}: ${settingsFieldLabel(firstInvalidKey(visibleErrorKeys, draft), status)}`
                : undefined}
              showDiscard={true}
              onSave={handleSaveSettings}
              onDiscard={handleDiscardSettings}
              saveLabel="Save Settings"
              touchTarget="always"
            />
          )}
        </div>
      )}
    </div>
  )
}
