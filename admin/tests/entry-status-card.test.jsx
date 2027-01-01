import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, cleanup as unmountRendered } from '@testing-library/react'
import EntryStatusCard from '../src/components/regime/EntryStatusCard'
import LiveStatusBar from '../src/components/regime/LiveStatusBar'
import { deriveEntryBlock } from '../src/utils/deriveEntryBlock.mjs'


// The Entry Status Regime row, not the Current Regime card's label with the same text.
const regimeRow = () => screen.getAllByText('Regime', { selector: 'span.text-2xs' })
  .map((label) => label.parentElement)
  .find((row) => /Allowed|Blocked|Reduced/.test(row.textContent))

describe('EntryStatusCard', () => {
  afterEach(() => vi.useRealTimers())

  it('shows the minimum buy countdown and what was bought in 24 hours and not sold', () => {
    vi.useFakeTimers()
    render(<EntryStatusCard healthMode="ACTIVE" regimeMode="HARVEST" quoteCurrency="USDC"
      minimumBuy={{ dueAt: Date.now() + 120_000, shortfallUsdc: 58, hold: null }}
      dailyBuy={{ heldUsdc: 1900, limitUsdc: 5000, reached: false }} />)
    expect(screen.getByText('Minimum buy: $58 due in 2m')).toBeTruthy()
    expect(screen.getByText('Bought in 24h, unsold: $1,900 of $5,000')).toBeTruthy()
    act(() => vi.advanceTimersByTime(120_000))
    expect(screen.getByText('Minimum buy: $58 due now')).toBeTruthy()
  })

  it('names the block that holds a due minimum buy', () => {
    const { container } = render(<EntryStatusCard healthMode="ACTIVE" regimeMode="HARVEST" quoteCurrency="USDC" entryBlock="drawdown pause"
      minimumBuy={{ dueAt: Date.now() - 1, shortfallUsdc: 58, hold: 'blocked' }} />)
    const line = screen.getByText('Minimum buy: $58 waiting, drawdown pause')
    expect(line).toBeTruthy()
    expect(line.className).toContain('text-amber-300')
    expect(line.previousElementSibling.className).toContain('bg-amber-400')
    expect(container.querySelector('.bg-cyan-400')).toBeNull()
  })

  it('applies amber emphasis and dot when dailyBuy.reached is true and neutral styling when below cap', () => {
    const { rerender } = render(
      <EntryStatusCard
        healthMode="ACTIVE"
        regimeMode="HARVEST"
        quoteCurrency="USDC"
        minimumBuy={{ dueAt: Date.now() + 120_000, shortfallUsdc: 58, hold: null }}
        dailyBuy={{ heldUsdc: 1900, limitUsdc: 5000, reached: false }}
      />,
    )
    const minBuyOk = screen.getByText('Minimum buy: $58 due in 2m')
    expect(minBuyOk.className).toContain('text-gray-400')
    expect(minBuyOk.previousElementSibling.className).toContain('bg-cyan-400')

    const dailyOk = screen.getByText('Bought in 24h, unsold: $1,900 of $5,000')
    expect(dailyOk.className).toContain('text-gray-400')
    expect(dailyOk.previousElementSibling.className).toContain('bg-gray-500')

    rerender(
      <EntryStatusCard
        healthMode="ACTIVE"
        regimeMode="HARVEST"
        quoteCurrency="USDC"
        dailyBuy={{ heldUsdc: 5000, limitUsdc: 5000, reached: true }}
      />,
    )
    const dailyReached = screen.getByText('Bought in 24h, unsold: $5,000 of $5,000')
    expect(dailyReached.className).toContain('text-amber-300')
    expect(dailyReached.previousElementSibling.className).toContain('bg-amber-400')
  })

  it('shows neither line while both features are off', () => {
    render(<EntryStatusCard healthMode="ACTIVE" regimeMode="HARVEST" minimumBuy={null} dailyBuy={null} />)
    expect(screen.queryByText(/Minimum buy:|Bought in 24h/)).toBeNull()
  })

  it('names the block instead of Ready for a drawdown-paused status', () => {
    const entryBlock = deriveEntryBlock({ health: { mode: 'ACTIVE' }, risk: { isDrawdownPaused: true } })
    render(<EntryStatusCard healthMode="ACTIVE" regimeMode="HARVEST" entryBlock={entryBlock} />)
    expect(screen.getByText('Buys blocked: drawdown pause')).toBeTruthy()
    expect(screen.queryByText('Ready')).toBeNull()
  })

  it('renders Ready when nothing blocks', () => {
    render(<EntryStatusCard healthMode="ACTIVE" regimeMode="HARVEST" entryBlock={null} />)
    expect(screen.getByText('Ready')).toBeTruthy()
  })

  it('renders Allowed with green dot for a ladder in TREND with trendScale > 0', () => {
    const { container } = render(
      <EntryStatusCard healthMode="ACTIVE" regimeMode="TREND" entryMode="ladder" trendScale={0.25} />
    )
    expect(screen.getByText('Allowed')).toBeTruthy()
    expect(screen.queryByText(/Reduced/)).toBeNull()
    expect(container.querySelector('.bg-green-400')).toBeTruthy()
    expect(container.querySelector('.bg-yellow-400')).toBeNull()
  })

  it('renders Reduced for a ladder fund while Cash Pacing buys single orders in TREND', () => {
    render(<EntryStatusCard healthMode="ACTIVE" regimeMode="TREND" entryMode="ladder" singleOrders trendScale={0.25} />)
    expect(screen.getByText('Reduced (0.25×)')).toBeTruthy()
    expect(screen.queryByText('Allowed')).toBeNull()
  })

  it('renders Blocked with red dot on the Regime row when sizeIsZero is true in CAUTION and HARVEST', () => {
    for (const regimeMode of ['CAUTION', 'HARVEST']) {
      const { unmount } = render(
        <EntryStatusCard healthMode="ACTIVE" regimeMode={regimeMode} sizeIsZero />
      )
      const regimeText = regimeRow().querySelector('span:last-child')
      expect(regimeText.textContent).toBe('Blocked')
      expect(regimeRow().querySelector('.bg-red-400')).toBeTruthy()
      unmount()
    }
  })

  it('keeps Allowed with green dot on the Regime row when sizeIsZero is false or omitted in CAUTION', () => {
    const { unmount } = render(<EntryStatusCard healthMode="ACTIVE" regimeMode="CAUTION" sizeIsZero={false} />)
    expect(screen.getByText('Allowed')).toBeTruthy()
    expect(regimeRow().querySelector('.bg-green-400')).toBeTruthy()
    expect(regimeRow().querySelector('.bg-red-400')).toBeNull()
    unmount()

    render(<EntryStatusCard healthMode="ACTIVE" regimeMode="CAUTION" />)
    expect(screen.getByText('Allowed')).toBeTruthy()
    expect(regimeRow().querySelector('.bg-green-400')).toBeTruthy()
    expect(regimeRow().querySelector('.bg-red-400')).toBeNull()
  })

  it('passes sizeIsZero from LiveStatusBar to the Regime row', () => {
    const base = { asset: 'BTC', market: { lastPrice: 100 }, position: {}, config: {}, prevPrice: 100, health: { mode: 'ACTIVE' }, regime: { mode: 'CAUTION' } }
    const { rerender } = render(<LiveStatusBar {...base} sizeIsZero />)
    expect(regimeRow().querySelector('.bg-red-400')).toBeTruthy()
    expect(screen.getByText('Blocked')).toBeTruthy()

    rerender(<LiveStatusBar {...base} sizeIsZero={false} />)
    expect(screen.getByText('Allowed')).toBeTruthy()
    expect(regimeRow().querySelector('.bg-green-400')).toBeTruthy()
  })

  it('renders Blocked for a ladder in TREND with trendScale 0', () => {
    render(<EntryStatusCard healthMode="ACTIVE" regimeMode="TREND" entryMode="ladder" trendScale={0} />)
    expect(screen.getByText('Blocked')).toBeTruthy()
  })

  it('renders Reduced with yellow dot when regimeMode is TREND and trendScale > 0', () => {
    const { container } = render(
      <EntryStatusCard
        healthMode="ACTIVE"
        regimeMode="TREND"
        trendScale={0.25}
      />
    )
    expect(screen.getByText('Reduced (0.25×)')).toBeTruthy()
    const dot = container.querySelector('.bg-yellow-400')
    expect(dot).toBeTruthy()
    expect(container.querySelector('.bg-red-400')).toBeNull()
  })

  it('renders Blocked with red dot when regimeMode is TREND and trendScale is 0', () => {
    const { container } = render(
      <EntryStatusCard
        healthMode="ACTIVE"
        regimeMode="TREND"
        trendScale={0}
      />
    )
    expect(screen.getByText('Blocked')).toBeTruthy()
    const dot = container.querySelector('.bg-red-400')
    expect(dot).toBeTruthy()
    expect(container.querySelector('.bg-yellow-400')).toBeNull()
  })

  it('renders Blocked with red dot when regimeMode is TREND and trendScale is missing or NaN', () => {
    const { container: c1 } = render(
      <EntryStatusCard
        healthMode="ACTIVE"
        regimeMode="TREND"
      />
    )
    expect(screen.getByText('Blocked')).toBeTruthy()
    expect(c1.querySelector('.bg-red-400')).toBeTruthy()
    unmountRendered()

    const { container: c2 } = render(
      <EntryStatusCard
        healthMode="ACTIVE"
        regimeMode="TREND"
        trendScale="not-a-number"
      />
    )
    expect(screen.getByText('Blocked')).toBeTruthy()
    expect(c2.querySelector('.bg-red-400')).toBeTruthy()
  })

  it('renders Allowed with green dot when regimeMode is not TREND', () => {
    const { container: c1 } = render(
      <EntryStatusCard
        healthMode="ACTIVE"
        regimeMode="HARVEST"
        trendScale={0}
      />
    )
    expect(screen.getByText('Allowed')).toBeTruthy()
    expect(c1.querySelector('.bg-green-400')).toBeTruthy()
    expect(c1.querySelector('.bg-red-400')).toBeNull()
    unmountRendered()

    const { container: c2 } = render(
      <EntryStatusCard
        healthMode="ACTIVE"
        regimeMode="CAUTION"
        trendScale={0.5}
      />
    )
    expect(screen.getByText('Allowed')).toBeTruthy()
    expect(c2.querySelector('.bg-green-400')).toBeTruthy()
    expect(c2.querySelector('.bg-red-400')).toBeNull()
  })

  it('displays explicit row labels (Gate, Regime, Bodies, Macro) and full macro regime names', () => {
    render(
      <EntryStatusCard
        healthMode="ACTIVE"
        regimeMode="HARVEST"
        celestial={{ bodiesActive: 2, tierSummary: '2/10' }}
        macroEnabled
        macro={{ mode: 'ACCUMULATION', score: 42 }}
      />,
    )
    expect(screen.getByText('Gate', { selector: 'span' })).toBeTruthy()
    expect(screen.getByText('Regime', { selector: 'span' })).toBeTruthy()
    expect(screen.getByText('Bodies', { selector: 'span' })).toBeTruthy()
    expect(screen.getByText('Macro', { selector: 'span' })).toBeTruthy()
    expect(screen.getByText('Accumulation')).toBeTruthy()
    expect(screen.queryByText(/Macro ACC/)).toBeNull()
  })

  it('renders actionable gate blocks and reached daily buy caps as deep links when fund route context is provided', () => {
    const { rerender } = render(
      <EntryStatusCard
        exchange="coinbase"
        pair="BTC-USDC"
        healthMode="ACTIVE"
        regimeMode="HARVEST"
        entryBlock="macro pause"
        quoteCurrency="USDC"
        dailyBuy={{ heldUsdc: 5000, limitUsdc: 5000, reached: true }}
      />,
    )
    const gateLink = screen.getByRole('link', { name: /Buys blocked: macro pause — Open Automation settings/ })
    expect(gateLink.getAttribute('href')).toBe('/coinbase/BTC-USDC/config?tab=automation')
    const dailyLink = screen.getByRole('link', { name: /Bought in 24h, unsold: \$5,000 of \$5,000 — Open Risk & Safety settings/ })
    expect(dailyLink.getAttribute('href')).toBe('/coinbase/BTC-USDC/config?tab=risk')
    // Regime row remains a static span
    expect(screen.getByText('Allowed').tagName).toBe('SPAN')

    rerender(
      <EntryStatusCard
        exchange="coinbase"
        pair="BTC-USDC"
        healthMode="ACTIVE"
        regimeMode="HARVEST"
        entryBlock="unresolved order placement"
        quoteCurrency="USDC"
        dailyBuy={{ heldUsdc: 1000, limitUsdc: 5000, reached: false }}
      />,
    )
    const txLink = screen.getByRole('link', { name: /Buys blocked: unresolved order placement — Open Transactions/ })
    expect(txLink.getAttribute('href')).toBe('/coinbase/BTC-USDC/transactions')
    expect(screen.getByText('Bought in 24h, unsold: $1,000 of $5,000').tagName).toBe('SPAN')

    rerender(
      <EntryStatusCard
        exchange="coinbase"
        pair="BTC-USDC"
        healthMode="ACTIVE"
        regimeMode="HARVEST"
        entryBlock={null}
      />,
    )
    expect(screen.queryByRole('link')).toBeNull()
    expect(screen.getByText('Ready').tagName).toBe('SPAN')
  })
})
