import React from 'react'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import CapitalAdjust from '../src/components/regime/CapitalAdjust'
import PositionCard from '../src/components/regime/PositionCard'
import EntryModeCard from '../src/components/regime/EntryModeCard'
import EntryModeSwitch from '../src/components/regime/EntryModeSwitch'
import { REGIME_TOOLTIPS } from '../src/components/regime/regimeTooltips'
import { EntryModeLadderCard, VolatilityClockCard } from '../src/components/config/RegimeConfigCards'
import { ENTRY_MODE_LABELS, entryModeLabel, ladderSizeModeLabel } from '../../shared/regime-fields.mjs'
import { saveFundConfig } from '../src/utils/fundConfigSave.mjs'

vi.mock('../src/utils/fundConfigSave.mjs', () => ({
  saveFundConfig: vi.fn(),
}))

afterEach(() => {
  vi.clearAllMocks()
})

describe('Inline capital edit affordance and live preview', () => {
  const baseApy = {
    engineStartTime: Date.now() - 86_400_000 * 3,
    availableCapital: 3250,
    capitalBasis: 10000,
    maxUsdcDeployed: 10000,
    deployedInPosition: 6750,
    elapsedDays: 3,
    cyclesPerDay: 2.5,
    estimatedApy: 18.4,
    projectionReady: true,
  }

  it('renders a bordered interactive Available capital button with a decorative edit icon at rest', () => {
    render(
      <PositionCard
        position={{ totalAsset: 0.0842, totalCostBasis: 6750, avgCostBasis: 80166.27, unrealizedPnL: 418.65, cyclesCompleted: 13 }}
        apy={baseApy}
        market={{ lastPrice: 85139 }}
        celestial={{ bodiesActive: 2, bodiesCompleted: 13 }}
        config={{ maxCycleBuys: 500 }}
        asset="BTC"
        exchange="coinbase"
        pairQuery="?pair=BTC-USDC"
      />,
    )

    const trigger = screen.getByRole('button', { name: /Available: \$3,250\.00/ })
    expect(trigger.className).toContain('border-cyan-500/60')
    expect(trigger.className).toContain('bg-cyan-500/10')
    const icon = trigger.querySelector('svg')
    expect(icon).toBeTruthy()
    expect(icon.getAttribute('aria-hidden')).toBe('true')
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
  })

  it('expands an inline tray inside PositionCard with live Deposited/Max Deployed preview and disables Apply when unchanged or invalid', () => {
    const addToast = vi.fn()
    render(
      <PositionCard
        position={{ totalAsset: 0.0842, totalCostBasis: 6750, avgCostBasis: 80166.27, unrealizedPnL: 418.65, cyclesCompleted: 13 }}
        apy={baseApy}
        market={{ lastPrice: 85139 }}
        config={{ maxCycleBuys: 500 }}
        asset="BTC"
        exchange="coinbase"
        pairQuery="?pair=BTC-USDC"
        addToast={addToast}
      />,
    )

    const trigger = screen.getByRole('button', { name: /Available: \$3,250\.00/ })
    fireEvent.click(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')

    // Surrounding position metrics stay visible while editing.
    expect(screen.getByText('BTC Held')).toBeTruthy()
    expect(screen.getByText('$6,750.00')).toBeTruthy()

    const input = screen.getByLabelText('Available ($)')
    const apply = screen.getByRole('button', { name: 'Apply capital adjustment' })
    expect(input.value).toBe('3250')
    expect(apply.disabled).toBe(true)

    // Typing a valid increase previews exact new Deposited and Max Deployed totals.
    fireEvent.change(input, { target: { value: '4000' } })
    expect(apply.disabled).toBe(false)
    expect(screen.getByText('$10,000.00 → $10,750.00')).toBeTruthy()
    expect(screen.getByText('$10,000.00 → $10,750.00 (+$750.00)')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()

    // Typing an invalid negative amount shows inline error without firing a detached toast.
    fireEvent.change(input, { target: { value: '-50' } })
    expect(apply.disabled).toBe(true)
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain('Enter a valid positive number')
    expect(input.getAttribute('aria-invalid')).toBe('true')
    expect(input.getAttribute('aria-describedby')).toBe(alert.id)
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(addToast).not.toHaveBeenCalled()
  })

  it('previews over-max deficit recovery when open position exceeds Max Deployed', () => {
    render(
      <CapitalAdjust
        apy={{ availableCapital: 0, capitalBasis: 1000, maxUsdcDeployed: 1000, deployedInPosition: 1200 }}
        exchange="coinbase"
        pairQuery="?pair=BTC-USDC"
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /Available: \$0\.00/ }))
    const input = screen.getByLabelText('Available ($)')
    const apply = screen.getByRole('button', { name: 'Apply capital adjustment' })

    // Initially at -200 headroom (noop): Apply disabled, deficit explained.
    expect(input.value).toBe('-200')
    expect(apply.disabled).toBe(true)
    expect(screen.getByText(/Open position is \$200\.00 above max/)).toBeTruthy()

    // Entering 0 clears the $200 deficit and previews +$200 to Deposited and Max Deployed.
    fireEvent.change(input, { target: { value: '0' } })
    expect(apply.disabled).toBe(false)
    expect(screen.getByText('$1,000.00 → $1,200.00')).toBeTruthy()
    expect(screen.getByText('$1,000.00 → $1,200.00 (+$200.00)')).toBeTruthy()
    expect(screen.getByText(/Includes \$200\.00 over-max deficit recovery/)).toBeTruthy()
  })

  it('reseeds an untouched draft on status refresh and blocks Apply and Enter from mutating config', () => {
    const { rerender } = render(
      <CapitalAdjust
        apy={baseApy}
        exchange="coinbase"
        pairQuery="?pair=BTC-USDC"
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /Available: \$3,250\.00/ }))
    const input = screen.getByLabelText('Available ($)')
    const apply = screen.getByRole('button', { name: 'Apply capital adjustment' })
    expect(input.value).toBe('3250')
    expect(apply.disabled).toBe(true)

    // Ordinary status refresh lowers headroom from 3250 to 3000 while max & deposited stay 10000.
    rerender(
      <CapitalAdjust
        apy={{ ...baseApy, availableCapital: 3000, deployedInPosition: 7000 }}
        exchange="coinbase"
        pairQuery="?pair=BTC-USDC"
      />,
    )

    expect(input.value).toBe('3000')
    expect(apply.disabled).toBe(true)
    fireEvent.click(apply)
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(saveFundConfig).not.toHaveBeenCalled()
  })

  it('keeps an intentionally edited target and updates its preview accurately across status refreshes', async () => {
    saveFundConfig.mockResolvedValue({
      kind: 'applied',
      config: { regime: { depositedCapital: 11000, maxUsdcDeployed: 11000 } },
    })
    const { rerender } = render(
      <CapitalAdjust
        apy={baseApy}
        exchange="coinbase"
        pairQuery="?pair=BTC-USDC"
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /Available: \$3,250\.00/ }))
    const input = screen.getByLabelText('Available ($)')
    const apply = screen.getByRole('button', { name: 'Apply capital adjustment' })

    fireEvent.change(input, { target: { value: '4000' } })
    expect(apply.disabled).toBe(false)
    expect(screen.getByText('$10,000.00 → $10,750.00 (+$750.00)')).toBeTruthy()

    // Status refreshes while the operator has an edited target of 4000.
    rerender(
      <CapitalAdjust
        apy={{ ...baseApy, availableCapital: 3000, deployedInPosition: 7000 }}
        exchange="coinbase"
        pairQuery="?pair=BTC-USDC"
      />,
    )

    expect(input.value).toBe('4000')
    expect(apply.disabled).toBe(false)
    expect(screen.getByText('$10,000.00 → $11,000.00')).toBeTruthy()
    expect(screen.getByText('$10,000.00 → $11,000.00 (+$1,000.00)')).toBeTruthy()

    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => {
      expect(saveFundConfig).toHaveBeenCalledWith('coinbase', '?pair=BTC-USDC', {
        regime: { depositedCapital: 11000, maxUsdcDeployed: 11000 },
      })
    })
  })

  it('fails closed when baseline maxUsdcDeployed is missing and formats inline bound errors with quoteCurrency', () => {
    const { rerender } = render(
      <CapitalAdjust
        apy={{ availableCapital: 20, capitalBasis: 100 }}
        exchange="coinbase"
        pairQuery="?pair=BTC-USDC"
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /Available: \$20\.00/ }))
    const input = screen.getByLabelText('Available ($)')
    const apply = screen.getByRole('button', { name: 'Apply capital adjustment' })

    fireEvent.change(input, { target: { value: '30' } })
    expect(apply.disabled).toBe(true)
    expect(screen.getByRole('alert').textContent).toContain('Max deployed capital is unavailable')
    expect(screen.queryByText(/→/)).toBeNull()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(saveFundConfig).not.toHaveBeenCalled()

    // Non-USD quote currency uses that quote currency in inline validation errors rather than $.
    rerender(
      <CapitalAdjust
        apy={{ availableCapital: 1000, capitalBasis: 500, maxUsdcDeployed: 2000 }}
        exchange="kraken"
        pairQuery="?pair=BTC-EUR"
        quoteCurrency="EUR"
      />,
    )
    const eurInput = screen.getByLabelText('Available (EUR)')
    fireEvent.change(eurInput, { target: { value: '0' } })
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain('-500.00 EUR')
    expect(alert.textContent).toContain('0 EUR')
    expect(alert.textContent).not.toContain('$')
    expect(screen.getByRole('button', { name: 'Apply capital adjustment' }).disabled).toBe(true)
  })
})

describe('Shared entry mode vocabulary and Fund Config cards', () => {
  it('uses canonical Single orders and Ladder labels across EntryModeCard, EntryModeSwitch, tooltip, and Fund Config', () => {
    expect(ENTRY_MODE_LABELS).toEqual({ reactive: 'Single orders', ladder: 'Ladder' })
    expect(entryModeLabel('reactive')).toBe('Single orders')
    expect(entryModeLabel('ladder')).toBe('Ladder')

    const { rerender } = render(
      <>
        <EntryModeCard entryMode="reactive" />
        <EntryModeSwitch mode="reactive" savedMode="reactive" onSelect={vi.fn()} />
        <div data-testid="entry-tooltip">{REGIME_TOOLTIPS.entryMode}</div>
        <EntryModeLadderCard
          regimeConfig={{ entryMode: 'ladder', ladderMaxAthDropPct: 80, ladderSizeMode: 'fibonacci' }}
          quoteCurrency="USDC"
          handleRegimeChange={vi.fn()}
        />
      </>,
    )

    // EntryModeCard shows Single orders and One order per trigger (never REACTIVE).
    expect(screen.getByText('One order per trigger')).toBeTruthy()
    expect(screen.queryByText('REACTIVE')).toBeNull()
    expect(screen.queryByText('LADDER')).toBeNull()

    // Tooltip uses Single orders and Ladder.
    const tooltip = screen.getByTestId('entry-tooltip')
    expect(tooltip.textContent).toContain('Single orders')
    expect(tooltip.textContent).toContain('Ladder')
    expect(tooltip.textContent).not.toContain('REACTIVE')
    expect(tooltip.textContent).not.toContain('LADDER')

    // Fund Config Entry Mode select uses Single orders and Ladder while preserving enum values.
    const select = screen.getByLabelText('Entry Mode')
    const options = within(select).getAllByRole('option').map(opt => [opt.value, opt.textContent])
    expect(options).toEqual([
      ['reactive', 'Single orders'],
      ['ladder', 'Ladder'],
    ])

    // EntryModeLadderCard summary prints formatted Size Mode label rather than raw lowercase enum key.
    expect(screen.getByText(/Fibonacci sizing across the ladder\./)).toBeTruthy()
    expect(screen.queryByText(/fibonacci sizing across the ladder/)).toBeNull()
    expect(ladderSizeModeLabel('fibonacci')).toBe('Fibonacci')
    expect(ladderSizeModeLabel('flat')).toBe('Flat')
    expect(ladderSizeModeLabel('linear')).toBe('Linear')
    expect(ladderSizeModeLabel('sqrt')).toBe('Sqrt')

    // Rerender in Ladder mode to confirm EntryModeCard heading is Ladder.
    rerender(<EntryModeCard entryMode="ladder" />)
    expect(screen.getAllByText('Ladder').find(el => el.className.includes('text-xl'))).toBeTruthy()
    expect(screen.getByText('No ladder resting')).toBeTruthy()
  })

  it('displays only one Ladder pause notice beside Minimum Buy in VolatilityClockCard', () => {
    render(
      <VolatilityClockCard
        config={{ productId: 'BTC-USDC' }}
        regimeConfig={{ entryMode: 'ladder', minBuyEnabled: true }}
        quoteCurrency="USDC"
        handleChange={vi.fn()}
        handleRegimeChange={vi.fn()}
      />,
    )

    expect(screen.getAllByText('Paused in Ladder mode')).toHaveLength(1)
    expect(screen.queryByText('Minimum Buy is paused while Entry Mode is set to Ladder.')).toBeNull()
  })
})
