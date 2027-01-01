import React, { StrictMode, useEffect, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import PanelErrorBoundary from '../src/components/ui/PanelErrorBoundary'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('PanelErrorBoundary', () => {
  it('renders plain operator guidance, hides raw error until Technical details is expanded, logs via componentDidCatch, and recovers on Retry panel', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    let shouldThrow = true
    const mounts = []

    function FlakyPanel() {
      useEffect(() => {
        mounts.push('mounted')
      }, [])
      if (shouldThrow) throw new Error('IPC socket closed unexpectedly')
      return <div>Volatility metrics loaded</div>
    }

    render(
      <PanelErrorBoundary title="Volatility metrics">
        <FlakyPanel />
      </PanelErrorBoundary>,
    )

    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain('Volatility metrics unavailable')
    expect(alert.textContent).toContain('This panel hit an unexpected error. Try reloading the panel.')
    // Raw diagnostic message is hidden behind the collapsed disclosure by default.
    expect(screen.queryByText('IPC socket closed unexpectedly')).toBeNull()

    expect(consoleError).toHaveBeenCalledWith(
      expect.stringContaining('[PanelErrorBoundary] Volatility metrics failed:'),
      expect.any(Error),
      expect.objectContaining({ componentStack: expect.any(String) }),
    )

    const detailsToggle = screen.getByRole('button', { name: 'Technical details' })
    expect(detailsToggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(detailsToggle)
    expect(detailsToggle.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText('IPC socket closed unexpectedly')).toBeTruthy()

    // Retry panel clears error state and remounts children with a fresh key.
    shouldThrow = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry panel' }))
    expect(screen.getByText('Volatility metrics loaded')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(mounts).toEqual(['mounted'])
  })

  it('returns cleanly to the fallback card without looping when a retried panel throws again', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    let attempts = 0

    function AlwaysBrokenPanel() {
      attempts += 1
      throw new Error(`Failure #${attempts}`)
    }

    render(
      <PanelErrorBoundary title="Risk limits">
        <AlwaysBrokenPanel />
      </PanelErrorBoundary>,
    )

    expect(screen.getByText('Risk limits unavailable')).toBeTruthy()
    const initialAttempts = attempts

    fireEvent.click(screen.getByRole('button', { name: 'Technical details' }))
    expect(screen.getByText(`Failure #${initialAttempts}`)).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Retry panel' }))
    expect(screen.getByText('Risk limits unavailable')).toBeTruthy()
    expect(attempts).toBeGreaterThan(initialAttempts)
    // Disclosure resets to collapsed on the new error.
    expect(screen.getByRole('button', { name: 'Technical details' }).getAttribute('aria-expanded')).toBe('false')
    expect(consoleError).toHaveBeenCalled()
  })

  it('collapses Technical details when a retried panel throws the exact same error message again', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    let attempts = 0

    function SameErrorPanel() {
      attempts += 1
      throw new Error('Identical panel failure')
    }

    render(
      <PanelErrorBoundary title="Risk limits">
        <SameErrorPanel />
      </PanelErrorBoundary>,
    )

    const initialAttempts = attempts
    const toggle = screen.getByRole('button', { name: 'Technical details' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')

    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText('Identical panel failure')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Retry panel' }))
    expect(attempts).toBeGreaterThan(initialAttempts)
    expect(screen.getByText('Risk limits unavailable')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Technical details' }).getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText('Identical panel failure')).toBeNull()
  })

  it('supports compact layout mode while preserving alert semantics and technical details disclosure', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})

    function BrokenCard() {
      throw new Error('Malformed card payload')
    }

    render(
      <PanelErrorBoundary title="Coinbase / BTC-USDC" compact className="h-full">
        <BrokenCard />
      </PanelErrorBoundary>,
    )

    const alert = screen.getByRole('alert')
    expect(alert.className).toContain('h-full')
    const heading = screen.getByRole('heading', { name: 'Coinbase / BTC-USDC unavailable' })
    expect(heading.className).toContain('text-xs')
    expect(screen.queryByText('Malformed card payload')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Technical details' }))
    expect(screen.getByText('Malformed card payload')).toBeTruthy()
  })

  it('invokes onRetry when Retry panel is clicked and automatically clears error state when resetKeys change', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const onRetry = vi.fn()
    let shouldThrow = true

    function SourcePanel({ source }) {
      if (shouldThrow) throw new Error(`Failed for ${source}`)
      return <div>Loaded for {source}</div>
    }

    const { rerender } = render(
      <PanelErrorBoundary title="Price chart" resetKeys={['coinbase']} onRetry={onRetry}>
        <SourcePanel source="coinbase" />
      </PanelErrorBoundary>,
    )

    expect(screen.getByText('Price chart unavailable')).toBeTruthy()

    // Re-rendering with an equal inline resetKeys array keeps the error state intact.
    rerender(
      <PanelErrorBoundary title="Price chart" resetKeys={['coinbase']} onRetry={onRetry}>
        <SourcePanel source="coinbase" />
      </PanelErrorBoundary>,
    )
    expect(screen.getByText('Price chart unavailable')).toBeTruthy()
    expect(onRetry).not.toHaveBeenCalled()

    // Changing a value in resetKeys clears the fallback automatically without calling onRetry.
    shouldThrow = false
    rerender(
      <PanelErrorBoundary title="Price chart" resetKeys={['cryptocom']} onRetry={onRetry}>
        <SourcePanel source="cryptocom" />
      </PanelErrorBoundary>,
    )
    expect(screen.getByText('Loaded for cryptocom')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(onRetry).not.toHaveBeenCalled()

    // Trigger another error and verify manual Retry panel invokes onRetry and remounts.
    shouldThrow = true
    rerender(
      <PanelErrorBoundary title="Price chart" resetKeys={['kraken']} onRetry={onRetry}>
        <SourcePanel source="kraken" />
      </PanelErrorBoundary>,
    )
    expect(screen.getByText('Price chart unavailable')).toBeTruthy()

    shouldThrow = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry panel' }))
    expect(onRetry).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Loaded for kraken')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('recovers from async onRetry in React StrictMode after simulated mount/unmount/remount', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    let resolveRetry

    function AsyncPanel({ payload }) {
      if (payload.malformed) throw new Error('Malformed payload')
      return <div>Recovered: {payload.label}</div>
    }

    function Harness() {
      const [payload, setPayload] = useState({ malformed: true, label: 'stale' })
      const handleRetry = () => {
        const { promise, resolve } = Promise.withResolvers()
        resolveRetry = () => {
          setPayload({ malformed: false, label: 'fresh' })
          resolve()
        }
        return promise
      }
      return (
        <StrictMode>
          <PanelErrorBoundary title="Async panel" onRetry={handleRetry}>
            <AsyncPanel payload={payload} />
          </PanelErrorBoundary>
        </StrictMode>
      )
    }

    render(<Harness />)
    expect(screen.getByText('Async panel unavailable')).toBeTruthy()

    // Initial synchronous remount still sees stale malformed payload until async refresh resolves.
    fireEvent.click(screen.getByRole('button', { name: 'Retry panel' }))
    expect(screen.getByText('Async panel unavailable')).toBeTruthy()

    await act(async () => {
      resolveRetry()
    })

    expect(screen.getByText('Recovered: fresh')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('ignores stale async retry settlement after resetKeys change', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    let resolveFirstRetry
    let renderCountForNewKey = 0

    function KeyedPanel({ keyId }) {
      if (keyId === 'range-1d') {
        renderCountForNewKey += 1
      }
      throw new Error(`Broken for ${keyId}`)
    }

    const onRetry = vi.fn(() => {
      const { promise, resolve } = Promise.withResolvers()
      resolveFirstRetry = resolve
      return promise
    })

    const { rerender } = render(
      <PanelErrorBoundary title="Scorecard" resetKeys={['range-7d']} onRetry={onRetry}>
        <KeyedPanel keyId="range-7d" />
      </PanelErrorBoundary>,
    )

    expect(screen.getByText('Scorecard unavailable')).toBeTruthy()

    // Trigger async retry for range-7d, leaving its promise pending.
    fireEvent.click(screen.getByRole('button', { name: 'Retry panel' }))
    expect(onRetry).toHaveBeenCalledTimes(1)

    // Switch resetKeys to range-1d before the stale range-7d retry settles.
    rerender(
      <PanelErrorBoundary title="Scorecard" resetKeys={['range-1d']} onRetry={onRetry}>
        <KeyedPanel keyId="range-1d" />
      </PanelErrorBoundary>,
    )

    expect(screen.getByText('Scorecard unavailable')).toBeTruthy()
    const rendersBeforeStaleResolve = renderCountForNewKey

    // Settling the stale range-7d retry must NOT reset or remount range-1d.
    await act(async () => {
      resolveFirstRetry()
    })

    expect(renderCountForNewKey).toBe(rendersBeforeStaleResolve)
    fireEvent.click(screen.getByRole('button', { name: 'Technical details' }))
    expect(screen.getByText('Broken for range-1d')).toBeTruthy()
  })

  it('formats raw transport errors via formatOperatorErrorText before displaying them in Technical details', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})

    function DisconnectedPanel() {
      throw new Error('IPC not connected (coinbase)')
    }

    render(
      <PanelErrorBoundary title="Order book">
        <DisconnectedPanel />
      </PanelErrorBoundary>,
    )

    expect(screen.getByText('Order book unavailable')).toBeTruthy()
    expect(screen.queryByText(/Coinbase engine is offline/)).toBeNull()
    expect(screen.queryByText(/IPC not connected/)).toBeNull()

    const toggle = screen.getByRole('button', { name: 'Technical details' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText(/Coinbase engine is offline/)).toBeTruthy()
    expect(screen.queryByText(/IPC not connected/)).toBeNull()
  })

  it('scrubs fabricated authorization, secret, and password fields before rendering Technical details', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})

    function LeakyPanel() {
      throw new Error('Proxy 502: Authorization: Bearer fab-panel-bearer-111; secret=fab-panel-secret-222; password=fab-panel-pass-333')
    }

    render(
      <PanelErrorBoundary title="Order book">
        <LeakyPanel />
      </PanelErrorBoundary>,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Technical details' }))
    const alertText = screen.getByRole('alert').textContent
    expect(alertText).toContain('Bearer [REDACTED]')
    expect(alertText).toContain('secret=[REDACTED]')
    expect(alertText).toContain('password=[REDACTED]')
    expect(alertText).not.toContain('fab-panel-bearer-111')
    expect(alertText).not.toContain('fab-panel-secret-222')
    expect(alertText).not.toContain('fab-panel-pass-333')
  })
})
