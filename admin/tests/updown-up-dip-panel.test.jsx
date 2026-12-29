import React from 'react'
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within, cleanup as unmountRendered } from '@testing-library/react'
import Panel from '../src/components/updown/UpDipPanel.jsx'
import useUpDip from '../src/hooks/useUpDip.js'

const api = vi.hoisted(() => ({ body: null, posts: [], reply: { ok: true, data: {} }, onPost: null }))
vi.mock('../src/utils/apiClient', async importOriginal => ({
  ...await importOriginal(),
  apiGet: async () => ({ ok: true, data: api.body }),
  apiPost: async (url, payload) => {
    api.posts.push({ url, payload })
    if (api.reply.ok) api.onPost?.()
    return api.reply
  },
}))
vi.mock('../src/hooks/useRealtimeRefresh', () => ({ default: () => {} }))
vi.mock('../src/components/updown/AppQuoteForm', () => ({ default: () => <div data-testid="quote-form" /> }))


function UpDipPanel() {
  const upDip = useUpDip(true)
  return <Panel {...upDip} />
}

const AT = Date.parse('2026-11-23T18:55:00Z')
const contract = { floor: 59800, ceiling: 61800, expiryDate: '2026-11-28' }
const held = { contract: { floor: 60600, ceiling: 62600 }, contracts: 1, cost: 790.96, entryPrice: 62177.93, openedAt: AT - 7200000, pnl: -423 }
const body = (over = {}) => ({
  success: true,
  latest: {
    at: AT, features: { price: 61338 },
    decision: { action: 'HOLD', reasons: ['P&L -423.00'] },
    signal: { action: 'ENTER', size: 1, contract, reasons: ['1m turned up to the EMA'] },
  },
  position: held,
  lastEntrySignal: null,
  ...over,
})

it('retries a failed Up Dip read from the inline alert', async () => {
  api.body = { success: false, error: 'Up Dip unavailable' }
  render(<UpDipPanel />)
  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toContain('Up Dip unavailable')

  api.body = body({ held: null })
  fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
  await screen.findByTestId('up-dip-signal')
  expect(screen.queryByRole('alert')).toBeNull()
})

it('headlines the market signal and labels the paper book decision separately', async () => {
  api.body = body()
  render(<UpDipPanel />)
  expect((await screen.findByTestId('up-dip-signal')).textContent).toContain('Enter position')
  expect(screen.getByTestId('up-dip-book').textContent).toContain('Hold position')
})

it('keeps paper books collapsed without duplicating the held-contract controls', async () => {
  api.body = body({ held: null })
  render(<UpDipPanel />)
  const signal = await screen.findByTestId('up-dip-signal')
  expect(screen.queryByText('Your contract')).toBeNull()
  const paper = signal.closest('details')
  expect(paper.open).toBe(false)
})

it('cautions on an ENTER signal while the paper book is holding', async () => {
  api.body = body()
  render(<UpDipPanel />)
  expect(await screen.findByText(/earlier paper entry is still open/i)).toBeTruthy()
})

it('shows the last ENTER signal once the window has closed', async () => {
  const b = body({ lastEntrySignal: { at: AT, btc: 61338, contract, bookHeld: true } })
  b.latest.signal = { action: 'STAND_ASIDE', reasons: ['no dip setup'] }
  api.body = b
  render(<UpDipPanel />)
  expect((await screen.findByTestId('up-dip-last-entry')).textContent).toContain('61,338')
})

it('falls back to the book decision when the gateway predates the signal field', async () => {
  const b = body()
  delete b.latest.signal
  delete b.lastEntrySignal
  api.body = b
  render(<UpDipPanel />)
  expect((await screen.findByTestId('up-dip-signal')).textContent).toContain('Hold position')
})

it('shows why the paper book is not taking a signal during its cooldown', async () => {
  const b = body({ position: null })
  b.latest.decision = { action: 'STAND_ASIDE', reasons: ['cooling down after exit (30 min)'] }
  api.body = b
  render(<UpDipPanel />)
  expect((await screen.findByTestId('up-dip-book')).textContent).toContain('cooling down')
})

describe('real costs', () => {
  const HOUR = 3_600_000
  const quotes = (over = {}) => ({
    spread: { 2000: { value: 49, source: 'quote', capturedAt: AT, ageMs: 3 * HOUR }, 500: { value: 0, source: 'default', capturedAt: null, ageMs: null } },
    listingSeen: true, last: { range: 2000, up: 61172, floor: 60200 }, lastRecorded: null, comparison: { coinbase: { n: 3 }, index: { n: 1 }, btcUsd: { n: 2 } }, ...over,
  })
  const show = async (over) => { api.body = body(over); const view = render(<UpDipPanel />); await screen.findByTestId('up-dip-signal'); return view }
  const costs = () => screen.getByTestId('up-dip-costs').textContent

  it('names the spread in force, its age and what a round trip costs', async () => {
    await show({ quotes: quotes() })
    expect(costs()).toContain('Spread $49 a side (your quote, 3h old)')
    expect(costs()).toContain('Round trip $52.98 a contract (10.9% of cost)')
    expect(screen.getByTestId('quote-form')).toBeTruthy()
  })

  it('says when the default spread applies', async () => {
    await show({ quotes: quotes({ spread: { 2000: { value: 35, source: 'default', capturedAt: null, ageMs: null }, 500: { value: 0 } }, last: null }) })
    expect(costs()).toContain('Spread $35 a side (default: no quote in 24h)')
    expect(costs()).toContain('Round trip $38.98 a contract')
    expect(costs()).not.toContain('% of cost')
    unmountRendered()
    await show({ quotes: quotes({ spread: { 2000: { value: 35, source: 'default', capturedAt: null, ageMs: null }, 500: { value: 0 } } }) })
    expect(costs()).toContain('Round trip $38.98 a contract (8.0% of cost)')
  })

  it('asks for a quote when no contract has been seen this week', async () => {
    await show({ quotes: quotes({ listingSeen: false }) })
    expect(costs()).toContain('No contract seen this week: paper entries assume the listing until you record a quote')
    unmountRendered()
    await show({ quotes: quotes() })
    expect(costs()).not.toContain('No contract seen')
  })

  it('compares the app price with all three sources only from ten quotes', async () => {
    await show({ quotes: quotes() })
    expect(costs()).toContain('Coinbase not enough yet (3/10)')
    expect(costs()).toContain('Crypto.com index not enough yet (1/10)')
    expect(costs()).toContain('Crypto.com BTC_USD not enough yet (2/10)')
    unmountRendered()
    await show({ quotes: quotes({ comparison: { coinbase: { n: 12, median: -4.31, p90: 10.2 }, index: { n: 12, median: 6, p90: 22 }, btcUsd: { n: 11, median: -9.5, p90: 18 } } }) })
    expect(costs()).toContain('Coinbase -$4.31, 90% within $10.20')
    expect(costs()).toContain('Crypto.com index +$6.00, 90% within $22.00')
    expect(costs()).toContain('Crypto.com BTC_USD -$9.50, 90% within $18.00')
    expect(costs()).toContain('late uploads are noisy')
  })

  it('shows BTC_USD as not enough yet when the server sends no comparison for it', async () => {
    await show({ quotes: quotes({ comparison: { coinbase: { n: 3 }, index: { n: 1 } } }) })
    expect(costs()).toContain('Crypto.com BTC_USD not enough yet (0/10)')
  })

  it('always says the rule lost money after costs', async () => {
    await show()
    expect(screen.getByText(/lost money out of sample after costs/i)).toBeTruthy()
  })

  it('states the backtest spread and floors', async () => {
    const backtest = { split: '2026-05-01', train: null, test: null }
    await show({ backtest: { ...backtest, spread: 35, listing: 'legacy' } })
    expect(screen.getByText(/spread \$35 a side, any \$100 floor/)).toBeTruthy()
    unmountRendered()
    await show({ backtest: { ...backtest, spread: 35, listing: 'grid' } })
    expect(screen.getByText(/spread \$35 a side, listed floors only/)).toBeTruthy()
    unmountRendered()
  })

  it('hides a pre-spread backtest and tucks the replacement command behind Technical details', async () => {
    await show({ backtest: { stale: 'pricing' } })
    const staleEl = screen.getByTestId('up-dip-backtest-stale')
    expect(staleEl.textContent).toContain('made before the spread was included')
    expect(staleEl.textContent).not.toContain('node scripts/backtest-up-dip.js')
    expect(screen.queryByText(/Out-of-sample after/)).toBeNull()

    const toggle = within(staleEl).getByRole('button', { name: 'Technical details' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(staleEl.textContent).toContain('Run from the app folder on the gateway machine:')
    expect(staleEl.textContent).toContain('node scripts/backtest-up-dip.js --candles data/updown/backtest/btc-usd-1m.json')
    expect(staleEl.textContent).toContain('--out data/updown/backtest/up-dip-report.json')
  })

  it('explains a methodology-mismatched Swing backtest and tucks its regeneration command behind Technical details', async () => {
    await show({ swing: { backtest: { stale: 'method' } } })
    const staleEl = screen.getByTestId('up-dip-backtest-stale')
    expect(staleEl.textContent).toContain('made with an older methodology')
    expect(staleEl.textContent).not.toContain('before the spread was included')
    expect(staleEl.textContent).not.toContain('node scripts/backtest-swing-dip.js')

    fireEvent.click(within(staleEl).getByRole('button', { name: 'Technical details' }))
    expect(staleEl.textContent).toContain('node scripts/backtest-swing-dip.js')
    expect(staleEl.textContent).toContain('swing-dip-report.json')
  })

  it('totals listed and assumed cycles apart', async () => {
    const summary = { cycles: 3, wins: 2, losses: 1, pnl: 12, worst: -4, gaps: 0,
      listed: { cycles: 1, wins: 1, losses: 0, pnl: 10 }, assumed: { cycles: 2, wins: 1, losses: 1, pnl: 2 } }
    await show({ summary })
    expect(screen.getByTestId('up-dip-listing-split').textContent).toBe('Listed contracts: 1/0 W/L, +$10.00 · Assumed listing: 1/1 W/L, +$2.00')
  })

  it('shows the archived book with its open loss', async () => {
    await show({ archived: { pricing: null, closedCycles: 14, pnl: 714.55, openPosition: { pnl: -527.53 } } })
    expect(screen.getByTestId('up-dip-archived').textContent).toBe('Previous book (no spread): 14 closed, +$714.55, open -$527.53 at archive')
    unmountRendered()
    await show({ archived: { pricing: { spread: true }, closedCycles: 2, pnl: -10, openPosition: null } })
    expect(screen.getByTestId('up-dip-archived').textContent).toBe('Previous book: 2 closed, -$10.00')
    unmountRendered()
    await show({ archived: { pricing: null, closedCycles: 1, pnl: 5, openPosition: { pnl: null } } })
    expect(screen.getByTestId('up-dip-archived').textContent).toContain('open position unpriced')
    unmountRendered()
    await show({ archived: { unreadable: true } })
    expect(screen.getByTestId('up-dip-archived').textContent).toContain('could not be read')
  })

  it('shows the shadow book archive too', async () => {
    await show({ shadow: { summary: null, archived: { pricing: null, closedCycles: 3, pnl: -12, openPosition: null } } })
    expect(screen.getByTestId('up-dip-archived').textContent).toContain('3 closed, -$12.00')
  })

  it('shows the swing book beside the shadow book, with its backtest', async () => {
    await show({
      shadow: { summary: null },
      swing: {
        summary: { cycles: 1, wins: 1, losses: 0, pnl: 512.4 },
        latest: { decision: { action: 'STAND_ASIDE', reasons: ['daily-trend filter: -29.36% vs 50-day average (stand aside below −4%)'] } },
        cycles: [{ openedAt: AT, closedAt: AT + 1, reason: 'knock_out_ceiling', entryBtc: 61000, exitBtc: 62500, pnl: 512.4, contract: { assumedListing: true } }],
        backtest: { split: '2026-09-01T00:00:00.000Z', train: { cycles: 36, winRate: 37.8, pnl: 3822.62, maxDrawdown: 900 }, test: { cycles: 14, winRate: 28.1, pnl: 51.28, maxDrawdown: 1217 } },
        startedAt: AT,
      },
    })
    const swing = screen.getByTestId('up-dip-swing')
    expect(within(swing).getByText('Swing Dip')).toBeTruthy()
    expect(within(swing).getByText('Swing · paper only · up to 3-day hold')).toBeTruthy()
    expect(within(swing).getByText(/KO ceiling · assumed listing/)).toBeTruthy()
    expect(within(swing).getByText(/not a forecast/)).toBeTruthy()
    expect(within(swing).getByText(/Swing tracking since/)).toBeTruthy()
    const shadow = screen.getByTestId('up-dip-shadow')
    expect(within(shadow).getByText('Up Dip Setup (Shadow)')).toBeTruthy()
    expect(within(shadow).queryByText(/not a forecast/)).toBeNull()
  })

  it('renders no swing card when the gateway has no swing book', async () => {
    await show({ swing: null })
    expect(screen.queryByTestId('up-dip-swing')).toBeNull()
  })

  it('marks a knock-out that was assumed', async () => {
    await show({ cycles: [{ openedAt: AT, closedAt: AT + 1, reason: 'knock_out_floor', entryBtc: 1, exitBtc: 2, pnl: -700, coinbaseTouched: null, uncertain: true }] })
    expect(screen.getByText(/KO floor · assumed/)).toBeTruthy()
  })

  it('says a frozen book position stopped being tracked, without the holding caution', async () => {
    await show({ needsReset: true, frozenAt: AT, position: held })
    expect(screen.getByText(/paper position · frozen/i)).toBeTruthy()
    expect(screen.queryByText(/earlier paper entry is still open/i)).toBeNull()
  })

  it('says when a book needs a reset, and which', async () => {
    await show({ needsReset: true, shadow: { needsReset: true, summary: null } })
    expect(screen.getByText(/The Up-dip paper book is paused/i)).toBeTruthy()
    expect(screen.getByText(/The shadow paper book is paused/i)).toBeTruthy()
    expect(document.body.textContent).not.toMatch(/scripts\/|\.js/)
  })

  it('says when it is waiting for index data', async () => {
    await show({ candles: { seeded: false, waitingFor: null } })
    expect(screen.getByText(/waiting for candle history/i)).toBeTruthy()
    unmountRendered()
    await show({ candles: { seeded: true, witnessPending: true, waitingFor: null } })
    expect(screen.getByText(/waiting for candle history/i)).toBeTruthy()
    unmountRendered()
    await show({ candles: { seeded: true, waitingFor: AT } })
    expect(screen.getByText(/waiting for index data/i)).toBeTruthy()
    unmountRendered()
    await show({ candles: { seeded: true, waitingFor: null } })
    expect(screen.queryByText(/waiting for/i)).toBeNull()
  })

  it('marks a knock-out only the index saw', async () => {
    const cycle = (over) => ({ openedAt: AT, closedAt: AT + 1, reason: 'knock_out_floor', entryBtc: 1, exitBtc: 2, pnl: -700, ...over })
    await show({ cycles: [cycle({ coinbaseTouched: false })] })
    expect(screen.getByText(/KO floor · index only/)).toBeTruthy()
    unmountRendered()
    await show({ cycles: [cycle({ coinbaseTouched: true })] })
    expect(screen.queryByText(/index only/)).toBeNull()
  })

  it('works with a gateway that sends none of this', async () => {
    await show()
    expect(screen.queryByTestId('up-dip-costs')).toBeNull()
    expect(screen.queryByTestId('up-dip-archived')).toBeNull()
  })
})

describe('resetting a frozen book', () => {
  const frozen = () => body({ needsReset: true, frozenAt: AT, summary: { pnl: 714.55 }, shadow: null })

  it('confirms, posts the reset and reloads the book', async () => {
    api.posts = []
    api.reply = { ok: true, data: { archivePath: 'x' } }
    api.body = frozen()
    api.onPost = () => { api.body = body({ shadow: null, archived: { closedCycles: 14, pnl: 714.55, pricing: null } }) }
    render(<UpDipPanel />)
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Reset it to resume; the current book is archived.')
    fireEvent.click(within(alert).getByRole('button', { name: 'Reset book' }))
    const dialog = await screen.findByRole('dialog')
    expect(dialog.textContent).toContain('Up-dip')
    expect(dialog.textContent).toContain('+$714.55')
    expect(api.posts).toEqual([])
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reset book' }))
    await screen.findByTestId('up-dip-archived')
    expect(api.posts).toEqual([{ url: '/api/updown/paper/reset', payload: { book: 'main' } }])
    expect(screen.queryByText(/is paused because/i)).toBeNull()
  })

  it('keeps the dialog open and shows the refusal when the server says no', async () => {
    api.posts = []
    api.onPost = null
    api.reply = { ok: false, status: 409, error: 'A gateway backup or restore is running' }
    api.body = frozen()
    render(<UpDipPanel />)
    fireEvent.click(within(await screen.findByRole('alert')).getByRole('button', { name: 'Reset book' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reset book' }))
    await within(dialog).findByText(/backup or restore is running/)
  })
})
