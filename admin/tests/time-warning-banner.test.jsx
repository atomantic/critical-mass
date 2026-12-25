import { afterEach, describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import TimeWarningBanner from '../src/components/updown/TimeWarningBanner'
import { MOTION_PAUSED_STORAGE_KEY, setMotionPaused } from '../src/hooks/useMotionPaused'

afterEach(() => {
  window.localStorage.removeItem(MOTION_PAUSED_STORAGE_KEY)
  setMotionPaused(false)
  window.localStorage.removeItem(MOTION_PAUSED_STORAGE_KEY)
})

describe('TimeWarningBanner accessibility (WCAG 2.2 SC 2.2.2 & 4.1.3)', () => {
  const HOUR = 3600000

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
