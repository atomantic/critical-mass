import React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import App from '../src/App'
import Overview from '../src/components/Overview'
import GatewayAccess from '../src/components/GatewayAccess'
import AlertBanner from '../src/components/sentinel/AlertBanner'
import { ToastProvider } from '../src/components/ui/Toast'
import { useToast } from '../src/components/useToast'
import { BrowserRouter } from '../src/lib/router'
import { formatOperatorError, formatOperatorErrorText, isTransportError } from '../src/utils/formatOperatorError.mjs'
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

describe('formatOperatorError', () => {
  it('translates IPC transport errors (including gateway Engine unavailable prefix) into plain operator copy while keeping raw details', () => {
    expect(isTransportError('IPC not connected (coinbase)')).toBe(true)
    expect(isTransportError('Engine unavailable: IPC not connected (coinbase)')).toBe(true)
    expect(isTransportError('IPC WebSocket not open (gemini)')).toBe(true)
    expect(isTransportError('Engine unavailable: IPC connection closed (gemini)')).toBe(true)
    expect(isTransportError('Engine unavailable: IPC client disconnected (coinbase)')).toBe(true)
    expect(isTransportError('IPC request timeout: regime:status (cryptocom)')).toBe(true)
    expect(isTransportError('Engine unavailable: IPC request timeout: regime:status (cryptocom)')).toBe(true)
    expect(isTransportError('API key denied')).toBe(false)

    const notConnected = formatOperatorError('Engine unavailable: IPC not connected (coinbase)')
    expect(notConnected.headline).toBe('Coinbase engine is offline')
    expect(notConnected.summary).not.toMatch(/IPC/i)
    expect(notConnected.technicalDetail).toBe('Engine unavailable: IPC not connected (coinbase)')
    expect(notConnected.isTransport).toBe(true)

    const wsClosed = formatOperatorError('IPC WebSocket not open (gemini)')
    expect(wsClosed.headline).toBe('Gemini engine is offline')
    expect(wsClosed.summary).not.toMatch(/IPC|WebSocket/i)
    expect(wsClosed.technicalDetail).toBe('IPC WebSocket not open (gemini)')

    const timeout = formatOperatorError('Engine unavailable: IPC request timeout: regime:fills (cryptocom)')
    expect(timeout.headline).toBe('Crypto.com engine did not respond in time')
    expect(timeout.summary).not.toMatch(/IPC/i)
    expect(timeout.technicalDetail).toBe('Engine unavailable: IPC request timeout: regime:fills (cryptocom)')

    const engineErr = formatOperatorError('Engine error: ledger read failed', { exchange: 'coinbase' })
    expect(engineErr.headline).toBe('Coinbase engine error')
    expect(engineErr.summary).toBe('ledger read failed')
    expect(engineErr.technicalDetail).toBeNull()

    const synthetic = formatOperatorError('Engine unreachable', { exchange: 'coinbase' })
    expect(synthetic.headline).toBe('Coinbase engine is offline')
    expect(synthetic.technicalDetail).toBeNull()

    expect(formatOperatorErrorText('Engine unavailable: IPC not connected (coinbase)')).toContain('Coinbase engine is offline')
    expect(formatOperatorErrorText('Engine unavailable: IPC not connected (coinbase)')).not.toContain('IPC not connected')
    expect(formatOperatorErrorText('Engine unavailable: IPC not connected (coinbase). Config unavailable')).toBe('Coinbase engine is offline. Config unavailable')
  })

  it('falls back to Exchange when exchange is missing or blank and trims surrounding whitespace', () => {
    expect(formatOperatorError('Engine unavailable: IPC not connected').headline).toBe('Exchange engine is offline')
    expect(formatOperatorError('Engine unreachable', { exchange: '' }).headline).toBe('Exchange engine is offline')
    expect(formatOperatorError('Engine unreachable', { exchange: '   ' }).headline).toBe('Exchange engine is offline')
    expect(formatOperatorError('Engine error: timeout', { exchange: '  coinbase  ' }).headline).toBe('Coinbase engine error')
    expect(formatOperatorError('Engine unavailable: IPC request timeout: regime:status (  cryptocom  )').headline).toBe('Crypto.com engine did not respond in time')
  })
})

describe('unified offline connectivity banner on fund routes', () => {
  function setupOfflineApi() {
    let offline = true
    const calls = { status: 0, fillsCycles: 0, fillsPaged: 0, manualTrades: 0 }
    mockApi([
      'GET /api/exchanges',
      'GET /api/sentinel/status',
      'GET /api/presets/aggressiveness',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
      'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
      'GET /api/coinbase/regime/fills?pair=BTC-USDC&paged=true&page=0&pageSize=100&side=all&cycle=all&sortField=timestamp&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100',
      'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
      'GET /api/coinbase/state?pair=BTC-USDC',
    ], async (url) => {
      if (url === '/api/exchanges') {
        return jsonReply({ exchanges: [{ name: 'coinbase', pair: 'BTC-USDC', productId: 'BTC-USDC', engineDown: offline }] })
      }
      if (url === '/api/sentinel/status') return jsonReply({ criticalAlerts: 0, warningAlerts: 0 })
      if (url.includes('/presets/aggressiveness')) return jsonReply({ presets: {} })
      if (url.includes('/regime/status')) {
        calls.status += 1
        return offline
          ? jsonReply({ error: 'Engine unavailable: IPC not connected (coinbase)' }, 503)
          : jsonReply({
            status: {
              isRunning: true,
              health: { mode: 'ACTIVE' },
              regime: { mode: 'HARVEST' },
              market: { lastPrice: 64000 },
              position: { cycleBuys: 0, totalAsset: 0, totalCostBasis: 0 },
              pendingOrders: [],
              lifecycle: { lifecycle: 'active' },
            },
          })
      }
      if (url.includes('/regime/fills/cycles')) {
        calls.fillsCycles += 1
        return offline
          ? jsonReply({ error: 'IPC not connected (coinbase)' }, 503)
          : jsonReply({ detailFills: [], fillCount: 0, fillCycleGroups: [] })
      }
      if (url.includes('/regime/fills?')) {
        calls.fillsPaged += 1
        return offline
          ? jsonReply({ error: 'IPC not connected (coinbase)' }, 503)
          : jsonReply({
            revision: 'r1',
            fills: [],
            cycleIds: [],
            summary: { totalBuys: 0, totalSells: 0, totalAssetBought: 0, totalBtcSold: 0, totalFees: 0, totalPnL: 0, totalHoldbackBtc: 0, totalHoldbackValue: 0 },
            pageInfo: { page: 0, pageCount: 1, total: 0, start: 0, end: 0, hasPrev: false, hasNext: false },
          })
      }
      if (url.includes('/regime/manual-trades')) {
        calls.manualTrades += 1
        return offline
          ? jsonReply({ error: 'IPC not connected (coinbase)' }, 503)
          : jsonReply({ success: true, trades: [] })
      }
      if (url.includes('/regime/config')) {
        return offline
          ? jsonReply({ error: 'IPC not connected (coinbase)' }, 503)
          : jsonReply({ config: { productId: 'BTC-USDC', maxCycleBuys: 3 } })
      }
      return jsonReply({})
    })
    return { setOffline: (value) => { offline = value }, calls }
  }

  it('renders a single unified offline banner on /coinbase/BTC-USDC, hides raw IPC text until Show details, and retries status + fills together', async () => {
    const api = setupOfflineApi()
    window.history.replaceState({}, '', '/coinbase/BTC-USDC')
    render(<BrowserRouter><App /></BrowserRouter>)

    await screen.findByText('Coinbase engine is offline')
    await screen.findByText('No cached fills available while the engine is offline.')
    // Only one connectivity banner inside <main> (no stacked RetryBanner / StoppedBanner / Fills unavailable banner).
    const alerts = within(screen.getByRole('main')).getAllByRole('alert')
    expect(alerts).toHaveLength(1)
    expect(screen.queryByText('Engine Unreachable')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Retry fills' })).toBeNull()
    expect(screen.queryByText(/IPC not connected/)).toBeNull()

    // Raw diagnostic text is revealed only on demand via Show details.
    fireEvent.click(screen.getByRole('button', { name: 'Show details' }))
    expect(screen.getByText('Engine unavailable: IPC not connected (coinbase)')).toBeTruthy()

    // One Retry connection button refreshes both engine status and fills.
    const statusBefore = api.calls.status
    const fillsBefore = api.calls.fillsCycles
    api.setOffline(false)
    fireEvent.click(screen.getByRole('button', { name: 'Retry connection' }))

    await waitFor(() => {
      expect(api.calls.status).toBeGreaterThan(statusBefore)
      expect(api.calls.fillsCycles).toBeGreaterThan(fillsBefore)
      expect(screen.queryByText('Coinbase engine is offline')).toBeNull()
    })
  })

  it('renders a single unified offline banner on /coinbase/BTC-USDC/transactions and retries status + fills together', async () => {
    const api = setupOfflineApi()
    window.history.replaceState({}, '', '/coinbase/BTC-USDC/transactions')
    render(<BrowserRouter><App /></BrowserRouter>)

    await screen.findByText('Coinbase engine is offline')
    await screen.findByText('No cached transactions available while the engine is offline.')
    expect(within(screen.getByRole('main')).getAllByRole('alert')).toHaveLength(1)
    expect(screen.queryByText('Engine Unreachable')).toBeNull()
    expect(screen.queryByText(/IPC not connected/)).toBeNull()

    const statusBefore = api.calls.status
    const fillsBefore = api.calls.fillsPaged
    api.setOffline(false)
    fireEvent.click(screen.getByRole('button', { name: 'Retry connection' }))

    await waitFor(() => {
      expect(api.calls.status).toBeGreaterThan(statusBefore)
      expect(api.calls.fillsPaged).toBeGreaterThan(fillsBefore)
      expect(screen.queryByText('Coinbase engine is offline')).toBeNull()
    })
  })
})

describe('human-readable health and regime pills on Overview', () => {
  it('renders readable labels for ENGINE_DOWN, AUTH_DENIED, STOPPED, SAFE, ACTIVE, and TREND without raw uppercase enums', async () => {
    const funds = [
      { name: 'coinbase', pair: 'BTC-USDC', productId: 'BTC-USDC' },
      { name: 'gemini', pair: 'ETH-USDC', productId: 'ETH-USDC' },
      { name: 'cryptocom', pair: 'SOL-USDC', productId: 'SOL-USDC' },
    ]
    mockApi([
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
      'GET /api/gemini/regime/status?pair=ETH-USDC',
      'GET /api/cryptocom/regime/status?pair=SOL-USDC',
    ], async (url) => {
      if (url.includes('/coinbase/')) {
        return jsonReply({
          status: { isRunning: false, engineDown: true, health: { mode: 'ENGINE_DOWN' }, regime: { mode: 'TREND' }, config: { trendScale: 0 }, market: { lastPrice: 60000 } },
        })
      }
      if (url.includes('/gemini/')) {
        return jsonReply({
          status: { isRunning: true, health: { mode: 'AUTH_DENIED' }, regime: { mode: 'HARVEST' }, market: { lastPrice: 3000 } },
        })
      }
      return jsonReply({
        status: { isRunning: true, health: { mode: 'SAFE' }, regime: { mode: 'CAUTION' }, market: { lastPrice: 150 } },
      })
    })

    render(
      <BrowserRouter>
        <Overview funds={funds} fundsLoaded refreshFunds={async () => funds} onAddFund={() => {}} />
      </BrowserRouter>,
    )

    await screen.findByText('Engine offline')
    expect(screen.getByText('API access denied')).toBeTruthy()
    expect(screen.getByText('Safe mode')).toBeTruthy()
    expect(screen.getByText('Trend')).toBeTruthy()
    expect(screen.getByText('Harvest')).toBeTruthy()
    expect(screen.getByText('Caution')).toBeTruthy()
    expect(screen.getByText('Buys blocked: API access denied')).toBeTruthy()
    expect(screen.getByText('Buys blocked: Safe mode')).toBeTruthy()

    for (const rawEnum of ['ENGINE_DOWN', 'AUTH_DENIED', 'STOPPED', 'SAFE', 'ACTIVE', 'TREND']) {
      expect(screen.queryByText(rawEnum, { exact: true })).toBeNull()
    }
  })
})

describe('GatewayAccess plain-language copy', () => {
  it('explains authentication and restarts without data/operator-auth.json or PM2', () => {
    render(
      <BrowserRouter>
        <ToastProvider>
          <GatewayAccess />
        </ToastProvider>
      </BrowserRouter>,
    )
    expect(document.body.textContent).not.toContain('data/operator-auth.json')
    expect(document.body.textContent).not.toContain('PM2')
    expect(document.body.textContent).toContain('secure hash')

    fireEvent.click(screen.getByRole('button', { name: 'Restart gateway' }))
    const dialog = screen.getByRole('dialog', { name: 'Restart the gateway?' })
    expect(within(dialog).getByText(/restarts the Critical Mass gateway server/i)).toBeTruthy()
    expect(dialog.textContent).not.toContain('PM2')
  })
})

describe('AlertBanner and ToastProvider vertical offset coordination', () => {
  function ToastTrigger() {
    const { addToast } = useToast()
    return (
      <button type="button" onClick={() => addToast({ type: 'info', message: 'Connection check scheduled' })}>
        Trigger toast
      </button>
    )
  }

  it('publishes --alert-banner-height from AlertBanner and offsets ToastProvider above it', async () => {
    mockApi([
      'GET /api/sentinel/status',
      'GET /api/sentinel/alerts?activeOnly=true&severities=critical&limit=10',
    ], async (url) => url.endsWith('/status')
      ? jsonReply({ criticalAlerts: 1, warningAlerts: 0 })
      : jsonReply({
        items: [{ id: 'a1', title: 'Coinbase engine unreachable', severity: 'critical', detectedAt: new Date().toISOString() }],
        total: 1,
        limit: 500,
        offset: 0,
      }))

    const { unmount } = render(
      <BrowserRouter>
        <ToastProvider>
          <AlertBanner />
          <ToastTrigger />
        </ToastProvider>
      </BrowserRouter>,
    )

    await screen.findByRole('link', { name: /View details/ })
    expect(document.documentElement.style.getPropertyValue('--alert-banner-height')).toBe('40px')

    fireEvent.click(screen.getByRole('button', { name: 'Trigger toast' }))
    const toastStack = screen.getByTestId('toast-stack')
    expect(toastStack.style.bottom).toBe('calc(1rem + var(--alert-banner-height, 0px))')
    expect(screen.getByText('Connection check scheduled')).toBeTruthy()

    unmount()
    expect(document.documentElement.style.getPropertyValue('--alert-banner-height')).toBe('')
  })
})
