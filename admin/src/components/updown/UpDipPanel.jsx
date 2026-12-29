import RetryBanner from '../ui/RetryBanner'
import StatusAlert from '../ui/StatusAlert'
import StatusBadge from '../ui/StatusBadge'
import LoadingState from '../ui/LoadingState'
import Card from '../ui/Card'
import { DARK_TEXT_TOKENS } from '../ui/contrastTokens.mjs'
import CollapsibleSection from '../ui/CollapsibleSection'
import ScrollableTableRegion from '../ui/ScrollableTableRegion'
import { plural } from '../../utils/plural.mjs'
import { memo, useId, useState } from 'react'
import { TrendingUp } from '../icons'
import Button from '../ui/Button'
import AppQuoteForm from './AppQuoteForm'
import ResetBookButton from './ResetBookButton'
import { formatSpread, formatUsd, formatDateTime, formatDuration } from '../../utils/format.mjs'
import { signedPrefix } from '../../utils/pnlFormat.mjs'
import { formatOperatorAction, formatOperatorReason } from '../../utils/formatOperatorError.mjs'

// Paper-only: shows what the Up dip setup would do and how its paper book is
// doing, plus the SHADOW book (same rule + daily-trend filter) and the SWING book
// (flush entry held for days on one contract) beside it.
// Nothing here (or behind /api/updown/up-dip) places an order.

const ACTION_STYLE = {
  ENTER: 'text-green-400 border-green-700 bg-green-900/30',
  ADD: 'text-emerald-300 border-emerald-700 bg-emerald-900/30',
  EXIT: 'text-amber-300 border-amber-700 bg-amber-900/30',
  HOLD: 'text-blue-300 border-blue-700 bg-blue-900/30',
  STAND_ASIDE: 'text-gray-300 border-gray-600 bg-gray-900',
}

const pnlColor = (v) => (v > 0 ? 'text-green-400' : v < 0 ? 'text-red-400' : 'text-gray-400')
const k = (v) => `${(v / 1000).toFixed(1)}k`
const FEE_PER_SIDE = 1.99
/** Dollars a $2,000 contract moves per BTC dollar. */
const SLOPE = 0.5
const LISTING_LABEL = { legacy: ', any $100 floor', grid: ', listed floors only' }
const regenerate = (script, report) => `node scripts/${script}.js --candles data/updown/backtest/btc-usd-1m.json --orders data/updown/import/order-history.jsonl --out data/updown/backtest/${report}.json`

function SourceGap({ label, gap }) {
  return <span>{label} {gap.median == null ? `not enough yet (${gap.n}/10)` : `${formatUsd(gap.median, { signed: true })}, 90% within ${formatUsd(gap.p90)}`}</span>
}

// What the app charges, whether its listings are known, and how its price compares.
function Costs({ quotes }) {
  const spread = quotes.spread[2000]
  const roundTrip = 2 * (spread.value * SLOPE + FEE_PER_SIDE)
  const { last, comparison: { coinbase, index, btcUsd = { n: 0 } } } = quotes
  return (
    <div data-testid="up-dip-costs" className="text-xs text-gray-300 mb-2 space-y-0.5">
      <div>
        Spread {formatSpread(spread.value)} a side ({spread.source === 'quote' ? `your quote, ${formatDuration(spread.ageMs, 'age')} old` : 'default: no quote in 24h'})
        {' · '}Round trip {formatUsd(roundTrip)} a contract{last && ` (${((100 * roundTrip) / (SLOPE * (last.up - last.floor) + FEE_PER_SIDE)).toFixed(1)}% of cost)`}
      </div>
      {!quotes.listingSeen && <div className="text-amber-300">No contract seen this week: paper entries assume the listing until you record a quote</div>}
      <div className="text-gray-400">
        App price against: <SourceGap label="Coinbase" gap={coinbase} /> · <SourceGap label="Crypto.com index" gap={index} /> · <SourceGap label="Crypto.com BTC_USD" gap={btcUsd} /> (late uploads are noisy)
      </div>
    </div>
  )
}

function ArchivedBook({ archived }) {
  if (!archived) return null
  if (archived.unreadable) return <div data-testid="up-dip-archived" className="text-xs text-gray-400 mt-1">Previous book could not be read and was archived as it was</div>
  const { openPosition } = archived
  const open = openPosition ? (openPosition.pnl == null ? ', open position unpriced' : `, open ${formatUsd(openPosition.pnl, { signed: true })} at archive`) : ''
  return (
    <div data-testid="up-dip-archived" className="text-xs text-gray-400 mt-1">
      {`Previous book${archived.pricing?.spread ? '' : ' (no spread)'}: ${archived.closedCycles} closed, ${formatUsd(archived.pnl, { signed: true })}${open}`}
    </div>
  )
}

function NeedsReset({ book, bookKey, pnl, onReset }) {
  return (
    <StatusAlert
      tone="warning"
      size="compact"
      className="flex-wrap mb-2"
      action={<ResetBookButton book={bookKey} name={book} pnl={pnl} onReset={onReset} />}
    >
      The {book} paper book is paused because it was priced differently. Reset it to resume; the current book is archived.
    </StatusAlert>
  )
}

function BacktestLine({ label, s }) {
  if (!s) return null
  return (
    <div className="flex justify-between gap-2">
      <span className="text-gray-400">{label}</span>
      <span className="font-mono tabular-nums">
        {s.cycles} cycles · {s.winRate ?? '---'}% · <span className={pnlColor(s.pnl)}>{formatUsd(s.pnl, { signed: true })}</span> · Max drawdown {formatUsd(s.maxDrawdown)}
      </span>
    </div>
  )
}

const STALE_BACKTEST_REASON = {
  method: 'This saved backtest was made with an older methodology, so it is hidden.',
  pricing: 'This saved backtest was made before the spread was included, so it is hidden.',
}

function StaleBacktest({ command, reason }) {
  const [showDetails, setShowDetails] = useState(false)
  const detailsId = useId()
  return (
    <div data-testid="up-dip-backtest-stale" className="text-xs border-t border-gray-700 pt-1.5 text-amber-300 space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span>
          {STALE_BACKTEST_REASON[reason] ?? STALE_BACKTEST_REASON.pricing} Regenerate the backtest report on the gateway host to display updated results.
        </span>
        <Button
          type="button"
          variant="quiet-muted"
          size="xs"
          aria-expanded={showDetails}
          aria-controls={detailsId}
          onClick={() => setShowDetails(open => !open)}
          className="shrink-0"
        >
          {showDetails ? 'Hide technical details' : 'Technical details'}
        </Button>
      </div>
      {showDetails && (
        <div id={detailsId} className="rounded border border-amber-800/60 bg-gray-950/60 px-2.5 py-2 text-gray-300 space-y-1">
          <div>Run from the app folder on the gateway machine:</div>
          <code className="block font-mono wrap-anywhere text-amber-200">{command}</code>
        </div>
      )}
    </div>
  )
}

// Cycles on a contract a quote showed, apart from those on an assumed one.
function ListingSplit({ summary }) {
  if (!summary.cycles || !summary.assumed) return null
  const part = (label, t) => <span>{label}: {t.wins}/{t.losses} W/L, <span className={pnlColor(t.pnl)}>{formatUsd(t.pnl, { signed: true })}</span></span>
  return (
    <div data-testid="up-dip-listing-split" className="text-xs text-gray-400 mb-2">
      {part('Listed contracts', summary.listed)} · {part('Assumed listing', summary.assumed)}
    </div>
  )
}

function CyclesTable({ cycles, label = 'Closed cycles' }) {
  if (!cycles?.length) return null
  return (
    <ScrollableTableRegion overflow="both" aria-label={label} className="max-h-48 mb-2">
      <table className="w-full text-xs">
        <caption className="sr-only">{label}</caption>
        <thead>
          <tr className="text-gray-400 border-b border-gray-700">
            <th scope="col" className="text-left py-0.5 pr-2">Closed</th>
            <th scope="col" className="px-1.5 text-right">BTC in→out</th>
            <th scope="col" className="px-1.5 text-right">How</th>
            <th scope="col" className="pl-1.5 text-right">P&L</th>
          </tr>
        </thead>
        <tbody>
          {cycles.map((c) => (
            <tr key={`${c.openedAt}-${c.closedAt}`} className="border-b border-gray-700/50">
              <td className="py-0.5 pr-2 whitespace-nowrap">{c.closedAt ? formatDateTime(c.closedAt) : '---'}</td>
              <td className="px-1.5 text-right font-mono whitespace-nowrap">{c.entryBtc?.toLocaleString()}→{c.exitBtc?.toLocaleString()}</td>
              <td className="px-1.5 text-right">{`${formatOperatorReason(c.reason)}${c.uncertain ? ' · assumed' : c.coinbaseTouched === false ? ' · index only' : ''}${c.contract?.assumedListing ? ' · assumed listing' : ''}`}</td>
              <td className={`pl-1.5 text-right font-mono whitespace-nowrap ${pnlColor(c.pnl)}`}>{formatUsd(c.pnl, { signed: true })}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </ScrollableTableRegion>
  )
}

// A second paper book beside the main one: the shadow and swing books share this card.
const SIDE_BOOKS = {
  shadow: {
    title: 'Up Dip Setup (Shadow)', badge: 'Shadow · paper only · daily-trend filter',
    note: 'This daily-trend filter is an experimental paper test.', tracking: 'Shadow tracking since',
  },
  swing: {
    title: 'Swing Dip', badge: 'Swing · paper only · up to 3-day hold',
    note: 'Enters on a flush rebound. The contract floor is the stop and the ceiling is the profit target.',
    tracking: 'Swing tracking since',
  },
}

function SideBook({ book, bookKey, onReset }) {
  const copy = SIDE_BOOKS[bookKey]
  const f = book.filter
  const decision = book.latest?.decision
  const pos = book.position
  const s = book.summary
  return (
    <div data-testid={`up-dip-${bookKey}`} className="bg-gray-800 rounded-lg p-4 border border-dashed border-purple-700">
      <div className="flex items-center justify-between mb-2 gap-2">
        <h2 className="text-sm font-semibold">{copy.title}</h2>
        <span className="text-xs uppercase tracking-wide text-purple-300 border border-purple-700 rounded-sm px-1.5 py-0.5 text-right">{copy.badge}</span>
      </div>
      <div className={`text-xs ${DARK_TEXT_TOKENS.amberAccent} mb-2`}>{copy.note}</div>
      {book.needsReset && <NeedsReset book={bookKey} bookKey={bookKey} pnl={book.summary?.pnl} onReset={onReset} />}

      {f && (
        <div className={`text-xs rounded-sm px-2 py-1 mb-2 border ${f.blocking ? 'border-amber-700 bg-amber-900/20' : 'border-gray-700 bg-gray-900'}`}>
          {f.sufficient ? (
            <>
              <div className="flex justify-between">
                <span className="text-gray-400">{f.smaPeriod}-day avg</span>
                <span className="font-mono">{f.sma?.toLocaleString(undefined, { maximumFractionDigits: 0 })}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-gray-400">BTC vs avg</span>
                <span className={`font-mono ${pnlColor(f.distancePct)}`}>{signedPrefix(f.distancePct)}{f.distancePct?.toFixed(2)}%</span>
              </div>
            </>
          ) : (
            <div className="text-amber-300">Insufficient daily history ({f.dailyCandles}/{f.smaPeriod} daily candles)</div>
          )}
          <div className={`font-semibold ${f.blocking ? 'text-amber-300' : 'text-green-400'}`}>
            {f.blocking ? 'Blocking new entries and adds' : 'Not blocking'} <span className="font-normal text-gray-400">(stand aside below −{f.maxBelowSmaPct}%)</span>
          </div>
        </div>
      )}

      {decision && (
        <div className="text-xs mb-2">
          <span className="text-gray-400">Now: </span>
          <span className="font-semibold">{formatOperatorAction(decision.action)}</span>
          {decision.reasons?.[0] && <span className="text-gray-400"> · {formatOperatorReason(decision.reasons[0])}</span>}
        </div>
      )}

      {pos && (
        <div className="bg-gray-900 rounded-sm px-2 py-1.5 mb-2 text-xs flex justify-between">
          <span>Up {k(pos.contract.floor)}–{k(pos.contract.ceiling)} ×{pos.contracts} @ {pos.entryPrice?.toLocaleString()}{book.needsReset && ` · frozen ${book.frozenAt ? formatDateTime(book.frozenAt) : '---'}`}</span>
          <span className={`font-mono ${pnlColor(pos.pnl)}`}>{formatUsd(pos.pnl, { signed: true })}</span>
        </div>
      )}

      {s && (
        <div className="grid grid-cols-2 gap-1.5 mb-2 text-xs">
          <div className="min-w-0 wrap-anywhere bg-gray-900 rounded-sm px-2 py-1">
            <div className="text-gray-400 text-xs">Trades</div>
            <div className="font-mono">{s.cycles}</div>
          </div>
          <div className="min-w-0 wrap-anywhere bg-gray-900 rounded-sm px-2 py-1">
            <div className="text-gray-400 text-xs">Wins</div>
            <div className="font-mono">{s.wins}</div>
          </div>
          <div className="min-w-0 wrap-anywhere bg-gray-900 rounded-sm px-2 py-1">
            <div className="text-gray-400 text-xs">Losses</div>
            <div className="font-mono">{s.losses}</div>
          </div>
          <div className="min-w-0 wrap-anywhere bg-gray-900 rounded-sm px-2 py-1">
            <div className="text-gray-400 text-xs">P&L</div>
            <div className={`font-mono font-semibold ${pnlColor(s.pnl)}`}>{formatUsd(s.pnl, { signed: true })}</div>
          </div>
        </div>
      )}
      {s && <ListingSplit summary={s} />}

      <CyclesTable cycles={book.cycles} label={`${copy.title} closed cycles`} />
      {book.backtest?.stale && <StaleBacktest reason={book.backtest.stale} command={regenerate('backtest-swing-dip', 'swing-dip-report')} />}
      {book.backtest && !book.backtest.stale && (
        <div className="text-xs border-t border-gray-700 pt-1.5 space-y-0.5">
          <div className="text-gray-400">Backtest (listed floors, app spread and fees) — not a forecast:</div>
          <BacktestLine label={`In-sample through ${book.backtest.split?.slice(0, 10)}`} s={book.backtest.train} />
          <BacktestLine label="Out-of-sample after" s={book.backtest.test} />
        </div>
      )}
      <ArchivedBook archived={book.archived} />
      {book.startedAt && <div className="text-xs text-gray-400 mt-1">{copy.tracking} {formatDateTime(book.startedAt)}</div>}
    </div>
  )
}

function UpDipPanel({ data, error, load }) {
  const book = data?.latest?.decision
  // Market signal = the rule as if flat. Gateways without it only report the book's own decision.
  const decision = data?.latest?.signal ?? book
  const hasSignal = !!data?.latest?.signal
  const lastEntry = data?.lastEntrySignal
  const pos = data?.position
  const s = data?.summary

  return (
    <>
    <Card>
      {error && (
        <RetryBanner variant="inline" className="justify-between mb-2 text-xs" message={error} onRetry={load} size="xs" />
      )}
      {!data && !error && <LoadingState message="Loading Up Dip…" className="text-xs py-2" />}
      {data?.quotes && <Costs quotes={data.quotes} />}
      {data?.quotes && <AppQuoteForm last={data.quotes.lastRecorded} onRecorded={load} />}
    </Card>
    <CollapsibleSection title="Up Dip paper books" contentClassName="px-4 pb-4 space-y-3">
      <div>
      <div className="flex items-center justify-between mb-2">
        <div className="flex items-center gap-2">
          <TrendingUp size={16} className="text-green-400" />
          <h2 className="text-sm font-semibold">Up Dip Setup</h2>
        </div>
        <StatusBadge tone="warning" appearance="soft" size="compact" className="uppercase tracking-wide">
          Paper only
        </StatusBadge>
      </div>

      {data?.needsReset && <NeedsReset book="Up-dip" bookKey="main" pnl={s?.pnl} onReset={load} />}
      {data?.candles && (!data.candles.seeded || data.candles.witnessPending) && <div className="text-xs text-amber-300 mb-2">Waiting for candle history</div>}
      {data?.candles?.seeded && !data.candles.witnessPending && data.candles.waitingFor && <div className="text-xs text-amber-300 mb-2">Waiting for index data since {formatDateTime(data.candles.waitingFor)}</div>}

      {decision && (
        <div data-testid="up-dip-signal" className={`border rounded-sm px-2 py-1.5 mb-2 ${ACTION_STYLE[decision.action] || ACTION_STYLE.STAND_ASIDE}`}>
          <div className="flex justify-between items-baseline">
            <span className="font-semibold text-sm">{hasSignal && <span className="text-xs font-normal text-gray-400">If flat: </span>}{formatOperatorAction(decision.action)}</span>
            <span className="text-xs text-gray-400">{data.latest.at ? formatDateTime(data.latest.at) : '---'} · BTC {data.latest.features?.price?.toLocaleString() ?? '---'}</span>
          </div>
          {decision.contract && (
            <div className="text-xs mt-0.5">
              Up {k(decision.contract.floor)}–{k(decision.contract.ceiling)} ×{decision.size ?? 1} · exp {decision.contract.expiryDate}
            </div>
          )}
          {decision.expected && (
            <div className="text-xs mt-0.5 text-gray-300">
              cost {formatUsd(decision.expected.costUsd)} · target BTC {decision.expected.targetBtc?.toLocaleString()} → {formatUsd(decision.expected.targetPnlUsd, { signed: true })} · floor KO {formatUsd(decision.expected.floorLossUsd, { signed: true })}
            </div>
          )}
          <ul className="text-xs mt-1 text-gray-300 list-disc pl-4">
            {decision.reasons.map((r, i) => <li key={i}>{formatOperatorReason(r)}</li>)}
          </ul>
          {hasSignal && decision.action === 'ENTER' && pos && !data.needsReset && (
            <div className="text-xs mt-1 text-amber-300">An earlier paper entry is still open. In the held-out backtest, repeat signals an hour or more into an open trade lost money.</div>
          )}
        </div>
      )}

      {lastEntry && decision?.action !== 'ENTER' && (
        <div data-testid="up-dip-last-entry" className="text-xs text-gray-400 mb-2">
          Last ENTER signal {lastEntry.at ? formatDateTime(lastEntry.at) : '---'} · BTC {lastEntry.btc?.toLocaleString()} · Up {k(lastEntry.contract.floor)}–{k(lastEntry.contract.ceiling)}{lastEntry.bookHeld && ' · paper book was already holding'}
        </div>
      )}

      {hasSignal && book && (pos || book.action !== decision.action) && (
        <div data-testid="up-dip-book" className="text-xs mb-2">
          <span className="text-gray-400">Paper book: </span>{formatOperatorAction(book.action)}{book.reasons?.[0] && ` · ${formatOperatorReason(book.reasons[0])}`}
        </div>
      )}

      {pos && (
        <div className="bg-gray-900 rounded-sm px-2 py-1.5 mb-2 text-xs">
          <div className="text-gray-400 text-xs">Paper position{data.needsReset && ` · frozen ${data.frozenAt ? formatDateTime(data.frozenAt) : '---'}, no longer tracked`}</div>
          <div className="flex justify-between">
            <span>Up {k(pos.contract.floor)}–{k(pos.contract.ceiling)} ×{pos.contracts} @ {pos.entryPrice?.toLocaleString()}</span>
            <span className={`font-mono ${pnlColor(pos.pnl)}`}>{formatUsd(pos.pnl, { signed: true })}</span>
          </div>
          <div className="text-xs text-gray-400">cost {formatUsd(pos.cost)} · opened {pos.openedAt ? formatDateTime(pos.openedAt) : '---'}</div>
        </div>
      )}

      {s && (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-2 xl:grid-cols-3 gap-1.5 mb-2 text-xs">
          <div className="min-w-0 wrap-anywhere bg-gray-900 rounded-sm px-2 py-1">
            <div className="text-gray-400 text-xs">Paper P&L</div>
            <div className={`font-mono font-semibold ${pnlColor(s.pnl)}`}>{formatUsd(s.pnl, { signed: true })}</div>
          </div>
          <div className="min-w-0 wrap-anywhere bg-gray-900 rounded-sm px-2 py-1">
            <div className="text-gray-400 text-xs">W/L</div>
            <div className="font-mono">{s.wins}/{s.losses}</div>
          </div>
          <div className="min-w-0 wrap-anywhere bg-gray-900 rounded-sm px-2 py-1">
            <div className="text-gray-400 text-xs">Worst</div>
            <div className={`font-mono ${pnlColor(s.worst)}`}>{formatUsd(s.worst, { signed: true })}</div>
          </div>
        </div>
      )}
      {s && <ListingSplit summary={s} />}

      <CyclesTable cycles={data?.cycles} label="Up Dip Setup closed cycles" />

      {data?.backtest?.stale && <StaleBacktest reason={data.backtest.stale} command={regenerate('backtest-up-dip', 'up-dip-report')} />}
      {data?.backtest && !data.backtest.stale && (
        <div className="text-xs border-t border-gray-700 pt-1.5 space-y-0.5">
          <div className="text-gray-400">Backtest, all dips (same rules, fees, knock-outs, spread {formatSpread(data.backtest.spread)} a side{LISTING_LABEL[data.backtest.listing] ?? ''}):</div>
          <BacktestLine label={`In-sample through ${data.backtest.split?.slice(0, 10)}`} s={data.backtest.train} />
          <BacktestLine label="Out-of-sample after" s={data.backtest.test} />
          <div className={DARK_TEXT_TOKENS.amberAccent}>High win rate, rare full-cost floor knock-outs.</div>
        </div>
      )}
      {data && <div className={`text-xs ${DARK_TEXT_TOKENS.amberAccent} mt-1`}>This rule lost money out of sample after costs. Watch, don&apos;t trade it.</div>}
      <ArchivedBook archived={data?.archived} />
      {data?.startedAt && <div className="text-xs text-gray-400 mt-1">Paper tracking since {formatDateTime(data.startedAt)}{s?.gaps > 0 && <span className={DARK_TEXT_TOKENS.amberAccent}> · {plural(s.gaps, 'candle gap')} (restart outage, bars missed)</span>}</div>}
    </div>
    {data?.shadow && <SideBook book={data.shadow} bookKey="shadow" onReset={load} />}
    {data?.swing && <SideBook book={data.swing} bookKey="swing" onReset={load} />}
    </CollapsibleSection>
    </>
  )
}

export default memo(UpDipPanel)
