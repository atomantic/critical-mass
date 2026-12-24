import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import StatusAlert from '../src/components/ui/StatusAlert'
import AuthDeniedBanner from '../src/components/regime/AuthDeniedBanner'
import BuysPausedBanner from '../src/components/regime/BuysPausedBanner'
import StoppedBanner from '../src/components/regime/StoppedBanner'
import TpSplitDialog from '../src/components/regime/TpSplitDialog'
import SecondChart from '../src/components/updown/SecondChart'
import TimeWarningBanner from '../src/components/updown/TimeWarningBanner'
import { MOTION_PAUSED_STORAGE_KEY, setMotionPaused } from '../src/hooks/useMotionPaused'
import { apiGet } from '../src/utils/apiClient'

vi.mock('../src/utils/apiClient', () => ({ apiGet: vi.fn(), apiPost: vi.fn() }))
vi.mock('../src/hooks/useBtcSeconds', () => ({
  default: () => ({
    bars: [],
    index: [],
    nowMs: 1_800_000_000_000,
    ages: { coinbase: null, index: null },
    error: null,
  }),
}))

afterEach(() => {
  window.localStorage.removeItem(MOTION_PAUSED_STORAGE_KEY)
  setMotionPaused(false)
  window.localStorage.removeItem(MOTION_PAUSED_STORAGE_KEY)
  vi.restoreAllMocks()
})

describe('StatusAlert rich banner slots', () => {
  it('supports icon, title, description, action, and children while preserving tone-to-role mapping', () => {
    render(
      <>
        <StatusAlert
          tone="error"
          icon={<span data-testid="err-icon">!</span>}
          title="Engine halted"
          description="Check API credentials."
          action={<button type="button">Retry</button>}
        >
          <div data-testid="extra-detail">HTTP 403</div>
        </StatusAlert>
        <StatusAlert
          tone="info"
          icon={<span data-testid="info-icon">i</span>}
          title="Syncing"
          description="Waiting for updates."
        />
      </>,
    )

    const alert = screen.getByRole('alert')
    expect(within(alert).getByText('Engine halted')).toBeTruthy()
    expect(within(alert).getByText('Check API credentials.')).toBeTruthy()
    expect(within(alert).getByTestId('extra-detail').textContent).toBe('HTTP 403')
    expect(within(alert).getByRole('button', { name: 'Retry' })).toBeTruthy()
    expect(screen.getByTestId('err-icon').closest('[aria-hidden="true"]')).toBeTruthy()

    const status = screen.getByRole('status')
    expect(within(status).getByText('Syncing')).toBeTruthy()
    expect(within(status).getByText('Waiting for updates.')).toBeTruthy()
    expect(screen.getByTestId('info-icon').closest('[aria-hidden="true"]')).toBeTruthy()
  })
})

describe('Regime banners standardized through StatusAlert', () => {
  it('renders AuthDeniedBanner with role="alert" and aria-hidden icon', () => {
    const onResume = vi.fn()
    render(
      <AuthDeniedBanner
        health={{ mode: 'AUTH_DENIED', reason: 'IP not allowlisted' }}
        handleResumeFromAuthDenied={onResume}
        resumingAuth={false}
      />,
    )
    const alert = screen.getByRole('alert')
    expect(within(alert).getByText('API key denied — trading paused')).toBeTruthy()
    expect(within(alert).getByText('IP not allowlisted')).toBeTruthy()
    expect(alert.querySelector('[aria-hidden="true"]')).toBeTruthy()
    fireEvent.click(within(alert).getByRole('button', { name: 'Resume' }))
    expect(onResume).toHaveBeenCalledTimes(1)
  })

  it('renders BuysPausedBanner with role="alert" and aria-hidden icon', () => {
    const onReset = vi.fn()
    render(
      <BuysPausedBanner
        buysPaused
        cycleBuys={5}
        maxCycleBuys={5}
        isRunning
        isDrainingOrClosed={false}
        onResetCycle={onReset}
        resettingCycle={false}
      />,
    )
    const alert = screen.getByRole('alert')
    expect(within(alert).getByText(/New buys paused — cycle buy-limit reached \(5\/5\)/)).toBeTruthy()
    expect(alert.querySelector('[aria-hidden="true"]')).toBeTruthy()
    fireEvent.click(within(alert).getByRole('button', { name: 'Reset cycle & resume buying' }))
    expect(onReset).toHaveBeenCalledTimes(1)
  })

  it('renders StoppedBanner stopped state with role="alert" and aria-hidden icon', () => {
    render(
      <StoppedBanner
        status={{ isRunning: false, market: { lastPrice: 95000, stale: false }, position: { totalAsset: 0 } }}
        showStopped
      />,
    )
    const alert = screen.getByRole('alert')
    expect(within(alert).getByText('Engine Stopped')).toBeTruthy()
    expect(within(alert).getByText('Live market data streaming · no trading')).toBeTruthy()
    expect(alert.querySelector('[aria-hidden="true"]')).toBeTruthy()
  })

  it('renders TpSplitDialog plan.error with role="alert" via StatusAlert', async () => {
    apiGet.mockResolvedValue({
      ok: true,
      data: {
        success: true,
        body: { id: 'body-1', assetQty: 0.02, costBasis: 2000, avgPrice: 100000 },
        units: [
          { orderId: 'u1', price: 95000, assetQty: 0.01, costBasis: 950 },
          { orderId: 'u2', price: 105000, assetQty: 0.01, costBasis: 1050 },
        ],
        suggestions: { value: 1, count: 1, price: 1 },
        cuts: [
          {
            cut: 1,
            error: 'Below exchange minimum order size',
            moved: { buyCount: 1, assetQty: 0.01, costBasis: 950, avgPrice: 95000, tp: { tpPrice: 97000, tpPct: 2 } },
            kept: { buyCount: 1, assetQty: 0.01, costBasis: 1050, avgPrice: 105000, tp: { skip: true } },
          },
        ],
      },
    })
    render(
      <TpSplitDialog
        split={{ bodyId: 'body-1', bodyLabel: '1' }}
        exchange="coinbase"
        pairQuery="?pair=BTC-USDC"
        onClose={vi.fn()}
        onConfirm={vi.fn()}
      />,
    )
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Below exchange minimum order size — move the line.')
  })
})

describe('SecondChart waiting status live role', () => {
  it('renders "Waiting for trades…" through StatusAlert with role="status"', () => {
    render(<SecondChart contract={null} held={null} />)
    const status = screen.getByRole('status')
    expect(status.textContent).toBe('Waiting for trades…')
  })
})

describe('TimeWarningBanner live announcements and bounded pulse (WCAG 2.2 SC 2.2.2 & 4.1.3)', () => {
  const HOUR = 3600000

  it('renders expired contract state through StatusAlert with role="alert"', () => {
    render(<TimeWarningBanner timeRemaining={0} expiry={new Date(Date.now() - 1000).toISOString()} />)
    const alert = screen.getByRole('alert')
    expect(within(alert).getByText('Contract has expired')).toBeTruthy()
    expect(within(alert).getByText(/Contract Setup/)).toBeTruthy()
  })

  it('announces only discrete zone transitions without repeating on 1-second clock ticks', () => {
    const { rerender } = render(<TimeWarningBanner timeRemaining={9 * HOUR} />)
    const live = screen.getByTestId('time-warning-live')
    expect(live.getAttribute('role')).toBe('status')
    expect(live.getAttribute('aria-live')).toBe('polite')
    expect(live.textContent).toBe('')

    // Ticking within Safe should not announce
    rerender(<TimeWarningBanner timeRemaining={9 * HOUR - 1000} />)
    expect(live.textContent).toBe('')

    // Safe -> Caution announces once
    rerender(<TimeWarningBanner timeRemaining={7 * HOUR} />)
    expect(live.textContent).toContain('Caution')
    const cautionSpan = live.firstChild

    // Ticking within Caution should not replace the announcement node
    rerender(<TimeWarningBanner timeRemaining={7 * HOUR - 1000} />)
    expect(live.firstChild).toBe(cautionSpan)

    // Caution -> Critical announces once
    rerender(<TimeWarningBanner timeRemaining={5 * HOUR} />)
    expect(live.textContent).toContain('Critical')

    // Critical -> Expired announces once and exposes StatusAlert role="alert"
    rerender(<TimeWarningBanner timeRemaining={0} expiry={new Date(Date.now() - 1000).toISOString()} />)
    expect(live.textContent).toContain('Expired')
    expect(screen.getByRole('alert')).toBeTruthy()
  })

  it('uses bounded pulse under 6 hours and disables animation when useMotionPaused is active', () => {
    const { rerender } = render(<TimeWarningBanner timeRemaining={5 * HOUR} />)
    const dot = screen.getByTestId('time-warning-critical-dot')
    expect(dot.className).toContain('animate-bounded-pulse')
    expect(dot.className).not.toContain('animate-pulse')
    expect(dot.getAttribute('aria-hidden')).toBe('true')

    setMotionPaused(true)
    rerender(<TimeWarningBanner timeRemaining={5 * HOUR - 1000} />)
    expect(screen.getByTestId('time-warning-critical-dot').className).not.toContain('animate-bounded-pulse')
  })
})
