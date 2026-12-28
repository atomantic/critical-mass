import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import TimeWarningBanner from '../src/components/updown/TimeWarningBanner'
import { MOTION_PAUSED_STORAGE_KEY, setMotionPaused } from '../src/hooks/useMotionPaused'

afterEach(() => {
  vi.useRealTimers()
  window.localStorage.removeItem(MOTION_PAUSED_STORAGE_KEY)
  setMotionPaused(false)
  window.localStorage.removeItem(MOTION_PAUSED_STORAGE_KEY)
})

describe('TimeWarningBanner accessibility (WCAG 2.2 SC 2.2.2 & 4.1.3)', () => {
  const HOUR = 3600000

  it('keeps counting down from expiry with no fresh tick and unchanged props, announcing each zone once', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-06-01T00:00:00Z'))
    const expiry = new Date(Date.now() + 8 * HOUR + 5000).toISOString()
    const { container } = render(<TimeWarningBanner timeRemaining={null} expiry={expiry} />)
    const live = screen.getByTestId('time-warning-live')
    const zoneLabel = () => container.querySelector('span.rounded-sm')?.textContent
    const advance = (ms) => act(() => { vi.advanceTimersByTime(ms) })

    expect(zoneLabel()).toBe('Safe')
    advance(10000) // 7h59m55s left: crosses the 8h Caution line with no new props
    expect(zoneLabel()).toBe('Caution')
    expect(live.textContent).toContain('Caution')
    const cautionNode = live.firstChild

    advance(1000) // ordinary clock tick inside Caution: no new announcement
    expect(live.firstChild).toBe(cautionNode)

    advance(2 * HOUR) // about 5h59m left: Critical
    expect(zoneLabel()).toBe('Critical')
    expect(live.textContent).toContain('Critical')

    advance(6 * HOUR) // past expiry
    expect(screen.getByText(/Contract has expired/)).toBeTruthy()
    expect(live.textContent).toContain('Expired')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('does not announce ordinary clock ticks while the countdown stays in Safe', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-06-01T00:00:00Z'))
    const expiry = new Date(Date.now() + 9 * HOUR).toISOString()
    render(<TimeWarningBanner timeRemaining={null} expiry={expiry} />)
    act(() => { vi.advanceTimersByTime(5000) })
    expect(screen.getByTestId('time-warning-live').textContent).toBe('')
  })

  it('preserves the calm muted-gray expired notice without asserting role="alert"', () => {
    const { container } = render(
      <TimeWarningBanner timeRemaining={0} expiry={new Date(Date.now() - 1000).toISOString()} />,
    )
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByText(/Contract has expired — signals are not expiry-gated/)).toBeTruthy()
    expect(container.querySelector('svg[aria-hidden="true"]')).toBeTruthy()
  })

  it('announces only discrete zone transitions without repeating on 1-second clock ticks', () => {
    const { rerender } = render(<TimeWarningBanner timeRemaining={9 * HOUR} />)
    const live = screen.getByTestId('time-warning-live')
    expect(live.getAttribute('role')).toBe('status')
    expect(live.getAttribute('aria-live')).toBe('polite')
    expect(live.getAttribute('aria-atomic')).toBe('true')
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

    // Critical -> Expired announces once via the polite status region (no assertive role="alert")
    rerender(<TimeWarningBanner timeRemaining={0} expiry={new Date(Date.now() - 1000).toISOString()} />)
    expect(live.textContent).toContain('Expired')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('uses bounded pulse under 6 hours and disables animation when useMotionPaused is active', () => {
    const { container, rerender } = render(<TimeWarningBanner timeRemaining={5 * HOUR} />)
    const dot = screen.getByTestId('time-warning-critical-dot')
    expect(dot.className).toContain('animate-bounded-pulse')
    expect(dot.className).not.toContain('animate-pulse')
    expect(dot.getAttribute('aria-hidden')).toBe('true')
    expect(container.querySelector('svg[aria-hidden="true"]')).toBeTruthy()

    setMotionPaused(true)
    rerender(<TimeWarningBanner timeRemaining={5 * HOUR - 1000} />)
    expect(screen.getByTestId('time-warning-critical-dot').className).not.toContain('animate-bounded-pulse')
  })
})
