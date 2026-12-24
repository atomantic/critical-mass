import React, { useEffect } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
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
})
