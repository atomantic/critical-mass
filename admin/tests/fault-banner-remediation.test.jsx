import React from 'react'
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import AuthDeniedBanner from '../src/components/regime/AuthDeniedBanner'
import StoppedBanner from '../src/components/regime/StoppedBanner'
import BuysPausedBanner from '../src/components/regime/BuysPausedBanner'
import EngineConnectivityBanner from '../src/components/shell/EngineConnectivityBanner'

describe('AuthDeniedBanner inline remediation links', () => {
  it('renders Exchange keys link to /keys/:exchange for API key denials beside Resume', () => {
    render(
      <AuthDeniedBanner
        health={{ mode: 'AUTH_DENIED', reason: '401 Unauthorized' }}
        exchange="coinbase"
        pair="BTC-USDC"
        handleResumeFromAuthDenied={vi.fn()}
        resumingAuth={false}
      />,
    )

    const link = screen.getByRole('link', { name: 'Exchange keys' })
    expect(link.getAttribute('href')).toBe('/keys/coinbase')
    expect(screen.getByRole('button', { name: 'Resume' })).toBeTruthy()
  })

  it('renders Engine logs link to /:exchange/:pair/logs when denialScope is orders', () => {
    render(
      <AuthDeniedBanner
        health={{ mode: 'AUTH_DENIED', denialScope: 'orders', reason: '403 Forbidden' }}
        exchange="coinbase"
        pair="BTC-USDC"
        handleResumeFromAuthDenied={vi.fn()}
        resumingAuth={false}
      />,
    )

    const link = screen.getByRole('link', { name: 'Engine logs' })
    expect(link.getAttribute('href')).toBe('/coinbase/BTC-USDC/logs')
    expect(screen.queryByRole('link', { name: 'Exchange keys' })).toBeNull()
  })

  it('omits remediation link when required route context is missing', () => {
    const { rerender } = render(
      <AuthDeniedBanner
        health={{ mode: 'AUTH_DENIED' }}
        handleResumeFromAuthDenied={vi.fn()}
        resumingAuth={false}
      />,
    )
    expect(screen.queryByRole('link')).toBeNull()

    rerender(
      <AuthDeniedBanner
        health={{ mode: 'AUTH_DENIED', denialScope: 'orders' }}
        exchange="coinbase"
        handleResumeFromAuthDenied={vi.fn()}
        resumingAuth={false}
      />,
    )
    expect(screen.queryByRole('link')).toBeNull()
  })
})

describe('StoppedBanner inline remediation links and Start engine button', () => {
  it('renders Engine logs link on unreachable state and omits it when route context is missing', () => {
    const { rerender } = render(
      <StoppedBanner
        unreachable
        exchange="coinbase"
        pair="BTC-USDC"
        onRetry={vi.fn()}
      />,
    )

    const link = screen.getByRole('link', { name: 'Engine logs' })
    expect(link.getAttribute('href')).toBe('/coinbase/BTC-USDC/logs')
    expect(screen.getByRole('button', { name: 'Retry status' })).toBeTruthy()

    rerender(<StoppedBanner unreachable onRetry={vi.fn()} />)
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('renders Engine logs link on blocked and retrying startup states, and omits it on starting or missing props', () => {
    const { rerender } = render(
      <StoppedBanner
        startup={{ state: 'blocked', error: 'API key missing' }}
        unreachable={false}
        exchange="coinbase"
        pair="BTC-USDC"
      />,
    )
    expect(screen.getByRole('link', { name: 'Engine logs' }).getAttribute('href')).toBe('/coinbase/BTC-USDC/logs')

    rerender(
      <StoppedBanner
        startup={{ state: 'retrying', error: 'Timeout' }}
        unreachable={false}
        exchange="coinbase"
        pair="BTC-USDC"
      />,
    )
    expect(screen.getByRole('link', { name: 'Engine logs' }).getAttribute('href')).toBe('/coinbase/BTC-USDC/logs')

    rerender(
      <StoppedBanner
        startup={{ state: 'starting' }}
        unreachable={false}
        exchange="coinbase"
        pair="BTC-USDC"
      />,
    )
    expect(screen.queryByRole('link')).toBeNull()

    rerender(
      <StoppedBanner
        startup={{ state: 'blocked', error: 'API key missing' }}
        unreachable={false}
      />,
    )
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('renders Engine logs link and invokes onStart from inline Start engine button on Engine Stopped state', () => {
    const onStart = vi.fn()
    const { rerender } = render(
      <StoppedBanner
        hasStatus
        isRunning={false}
        hasPriceOrPosition
        unreachable={false}
        showStopped
        exchange="coinbase"
        pair="BTC-USDC"
        onStart={onStart}
        starting={false}
      />,
    )

    const link = screen.getByRole('link', { name: 'Engine logs' })
    expect(link.getAttribute('href')).toBe('/coinbase/BTC-USDC/logs')

    const startButton = screen.getByRole('button', { name: 'Start engine' })
    fireEvent.click(startButton)
    expect(onStart).toHaveBeenCalledTimes(1)

    rerender(
      <StoppedBanner
        hasStatus
        isRunning={false}
        hasPriceOrPosition
        unreachable={false}
        showStopped
        exchange="coinbase"
        pair="BTC-USDC"
        onStart={onStart}
        starting
      />,
    )
    const startingButton = screen.getByRole('button', { name: 'Starting…' })
    expect(startingButton.getAttribute('aria-busy')).toBe('true')
    fireEvent.click(startingButton)
    expect(onStart).toHaveBeenCalledTimes(1)
  })

  it('omits Start engine button and logs link when onStart or route context are absent', () => {
    render(
      <StoppedBanner
        hasStatus
        isRunning={false}
        hasPriceOrPosition
        unreachable={false}
        showStopped
      />,
    )

    expect(screen.queryByRole('link')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Start engine' })).toBeNull()
  })
})

describe('EngineConnectivityBanner inline Engine logs link', () => {
  it('renders Engine logs link beside Show details and Retry connection when exchange and pair are present', () => {
    render(
      <EngineConnectivityBanner
        exchange="coinbase"
        pair="BTC-USDC"
        error="Engine unavailable: IPC not connected (coinbase)"
        onRetry={vi.fn()}
      />,
    )

    const link = screen.getByRole('link', { name: /Engine logs/ })
    expect(link.getAttribute('href')).toBe('/coinbase/BTC-USDC/logs')
    expect(screen.getByRole('button', { name: 'Show details' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Retry connection' })).toBeTruthy()
  })

  it('omits Engine logs link when pair or exchange is missing', () => {
    const { rerender } = render(
      <EngineConnectivityBanner
        exchange="coinbase"
        error="Engine unavailable: IPC not connected (coinbase)"
        onRetry={vi.fn()}
      />,
    )
    expect(screen.queryByRole('link')).toBeNull()

    rerender(
      <EngineConnectivityBanner
        pair="BTC-USDC"
        error="Engine unavailable: IPC not connected"
        onRetry={vi.fn()}
      />,
    )
    expect(screen.queryByRole('link')).toBeNull()
  })
})

describe('BuysPausedBanner inline Limits settings link', () => {
  it('renders Limits settings link resolved via resolveRemediationTarget beside Reset cycle & resume buying', () => {
    render(
      <BuysPausedBanner
        buysPaused
        cycleBuys={5}
        maxCycleBuys={5}
        isRunning
        isDrainingOrClosed={false}
        onResetCycle={vi.fn()}
        resettingCycle={false}
        cycleResetHours={24}
        exchange="coinbase"
        pair="BTC-USDC"
      />,
    )

    const link = screen.getByRole('link', { name: 'Limits settings' })
    expect(link.getAttribute('href')).toBe('/coinbase/BTC-USDC/config?tab=core')
    expect(screen.getByRole('button', { name: 'Reset cycle & resume buying' })).toBeTruthy()
  })

  it('still renders Limits settings when engine is not running and omits it when exchange or pair is missing', () => {
    const { rerender } = render(
      <BuysPausedBanner
        buysPaused
        cycleBuys={5}
        maxCycleBuys={5}
        isRunning={false}
        isDrainingOrClosed={false}
        cycleResetHours={0}
        exchange="coinbase"
        pair="BTC-USDC"
      />,
    )
    expect(screen.getByRole('link', { name: 'Limits settings' }).getAttribute('href')).toBe('/coinbase/BTC-USDC/config?tab=core')
    expect(screen.queryByRole('button', { name: 'Reset cycle & resume buying' })).toBeNull()

    rerender(
      <BuysPausedBanner
        buysPaused
        cycleBuys={5}
        maxCycleBuys={5}
        isRunning
        isDrainingOrClosed={false}
        onResetCycle={vi.fn()}
        resettingCycle={false}
        cycleResetHours={0}
      />,
    )
    expect(screen.queryByRole('link')).toBeNull()
    expect(screen.getByRole('button', { name: 'Reset cycle & resume buying' })).toBeTruthy()
  })
})
