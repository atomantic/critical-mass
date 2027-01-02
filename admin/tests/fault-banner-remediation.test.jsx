import React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import App from '../src/App'
import { BrowserRouter } from '../src/lib/router'
import AuthDeniedBanner from '../src/components/regime/AuthDeniedBanner'
import StoppedBanner from '../src/components/regime/StoppedBanner'
import BuysPausedBanner from '../src/components/regime/BuysPausedBanner'
import EngineConnectivityBanner from '../src/components/shell/EngineConnectivityBanner'
import { jsonReply, mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

vi.mock('../src/components/LegacyDcaBanner', () => ({ default: () => null }))
vi.mock('../src/hooks/useTradeEvents', () => ({ useTradeEvents: () => {} }))
vi.mock('../src/hooks/useRealtimeConnection', () => ({ useRealtimeConnection: () => true }))
vi.mock('../src/components/charts/RegimePriceChart', () => ({ default: () => <div>Price chart</div> }))
vi.mock('../src/components/charts/VolatilityChart', () => ({ default: () => <div>Volatility chart</div> }))
vi.mock('../src/components/charts/RegimeTimeline', () => ({ default: () => <div>Regime timeline</div> }))
vi.mock('../src/components/celestial/CelestialVisualization', () => ({ default: () => <div>Celestial visualization</div> }))

beforeEach(() => {
  fakeRealtime({ shared: true, startConnected: true })
  document.documentElement.style.removeProperty('--alert-banner-height')
  document.body.style.paddingBottom = ''
})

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

  it('hides Start engine for closed or silent/engine-down funds while retaining Engine logs link', () => {
    const onStart = vi.fn()
    const { rerender } = render(
      <StoppedBanner
        hasStatus
        isRunning={false}
        hasPriceOrPosition
        lifecycle="closed"
        unreachable={false}
        showStopped
        exchange="coinbase"
        pair="BTC-USDC"
        onStart={onStart}
      />,
    )

    expect(screen.getByRole('link', { name: 'Engine logs' }).getAttribute('href')).toBe('/coinbase/BTC-USDC/logs')
    expect(screen.queryByRole('button', { name: 'Start engine' })).toBeNull()

    rerender(
      <StoppedBanner
        status={{ isRunning: false, lifecycle: { lifecycle: 'closed' }, market: { lastPrice: 64000 } }}
        unreachable={false}
        showStopped
        exchange="coinbase"
        pair="BTC-USDC"
        onStart={onStart}
      />,
    )
    expect(screen.getByRole('link', { name: 'Engine logs' }).getAttribute('href')).toBe('/coinbase/BTC-USDC/logs')
    expect(screen.queryByRole('button', { name: 'Start engine' })).toBeNull()

    rerender(
      <StoppedBanner
        hasStatus
        isRunning={false}
        statusSilent
        hasPriceOrPosition
        lifecycle="active"
        unreachable={false}
        showStopped
        exchange="coinbase"
        pair="BTC-USDC"
        onStart={onStart}
      />,
    )
    expect(screen.getByRole('link', { name: 'Engine logs' }).getAttribute('href')).toBe('/coinbase/BTC-USDC/logs')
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

describe('routed fund dashboard StoppedBanner lifecycle gating', () => {
  function setupFundDashboardApi(statusPayload, { fundMeta = {}, onStartPost } = {}) {
    mockApi([
      'GET /api/exchanges',
      'GET /api/sentinel/status',
      'GET /api/presets/aggressiveness',
      'GET /api/coinbase/keys',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
      'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
      'GET /api/coinbase/regime/fills?pair=BTC-USDC&paged=true&page=0&pageSize=100&side=all&cycle=all&sortField=timestamp&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100',
      'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
      'GET /api/coinbase/state?pair=BTC-USDC',
      'POST /api/coinbase/regime/start?pair=BTC-USDC',
    ], async (url, options) => {
      if (url === '/api/exchanges') {
        return jsonReply({
          exchanges: [{
            name: 'coinbase',
            pair: 'BTC-USDC',
            productId: 'BTC-USDC',
            regimeRunning: false,
            ...fundMeta,
          }],
        })
      }
      if (url === '/api/sentinel/status') return jsonReply({ criticalAlerts: 0, warningAlerts: 0 })
      if (url.includes('/presets/aggressiveness')) return jsonReply({ presets: {} })
      if (url === '/api/coinbase/keys') return jsonReply({ configured: true })
      if (url.includes('/regime/status')) return jsonReply({ status: statusPayload })
      if (url.includes('/regime/config')) return jsonReply({ config: { productId: 'BTC-USDC', maxCycleBuys: 3 } })
      if (url.includes('/regime/fills/cycles')) return jsonReply({ detailFills: [], fillCount: 0, fillCycleGroups: [] })
      if (url.includes('/regime/manual-trades')) return jsonReply({ success: true, trades: [] })
      if (url.includes('/regime/start') && options?.method === 'POST') {
        onStartPost?.()
        return jsonReply({ success: true })
      }
      return jsonReply({})
    })
  }

  it('shows Reopen in the header and omits inline Start engine for closed funds while retaining Engine logs', async () => {
    setupFundDashboardApi(
      {
        isRunning: false,
        lifecycle: { lifecycle: 'closed' },
        market: { lastPrice: 64000 },
      },
      { fundMeta: { lifecycle: 'closed' } },
    )

    window.history.replaceState({}, '', '/coinbase/BTC-USDC')
    render(<BrowserRouter><App /></BrowserRouter>)

    await screen.findByRole('button', { name: 'Reopen' })
    const main = screen.getByRole('main')
    await within(main).findByText('Engine Stopped')

    const logsLink = within(main).getByRole('link', { name: 'Engine logs' })
    expect(logsLink.getAttribute('href')).toBe('/coinbase/BTC-USDC/logs')
    expect(screen.queryByRole('button', { name: 'Start' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Start engine' })).toBeNull()
  })

  it('exposes inline Start engine alongside Engine logs for eligible stopped funds and posts start on click', async () => {
    const onStartPost = vi.fn()
    setupFundDashboardApi(
      {
        isRunning: false,
        lifecycle: { lifecycle: 'active' },
        market: { lastPrice: 64000 },
      },
      { fundMeta: { lifecycle: 'active' }, onStartPost },
    )

    window.history.replaceState({}, '', '/coinbase/BTC-USDC')
    render(<BrowserRouter><App /></BrowserRouter>)

    await screen.findByRole('button', { name: 'Start' })
    const main = screen.getByRole('main')
    await within(main).findByText('Engine Stopped')

    const logsLink = within(main).getByRole('link', { name: 'Engine logs' })
    expect(logsLink.getAttribute('href')).toBe('/coinbase/BTC-USDC/logs')

    const startEngineButton = within(main).getByRole('button', { name: 'Start engine' })
    expect(startEngineButton.disabled).toBe(false)
    fireEvent.click(startEngineButton)
    await waitFor(() => expect(onStartPost).toHaveBeenCalledTimes(1))
  })

  it('omits Start engine when engine status is unavailable (engineDown) while retaining Engine logs', async () => {
    setupFundDashboardApi(
      {
        isRunning: false,
        engineDown: true,
        lifecycle: { lifecycle: 'active' },
        market: { lastPrice: 64000 },
      },
      { fundMeta: { lifecycle: 'active', engineDown: true } },
    )

    window.history.replaceState({}, '', '/coinbase/BTC-USDC')
    render(<BrowserRouter><App /></BrowserRouter>)

    const main = screen.getByRole('main')
    await within(main).findByText('Coinbase engine is offline')

    const logsLinks = within(main).getAllByRole('link', { name: /Engine logs/ })
    expect(logsLinks.some(link => link.getAttribute('href') === '/coinbase/BTC-USDC/logs')).toBe(true)
    expect(screen.queryByRole('button', { name: 'Start' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Start engine' })).toBeNull()
  })
})
