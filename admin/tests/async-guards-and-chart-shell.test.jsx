import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import useCandleData from '../src/hooks/useCandleData'
import BTCPriceChart from '../src/components/charts/BTCPriceChart'
import CapitalAdjust from '../src/components/regime/CapitalAdjust'
import FillRecalculation from '../src/components/regime/FillRecalculation'
import AIProviders from '../src/components/ai/Providers'
import { renderWithToasts } from './renderWithToasts'
import { fakeRealtime } from './fixtures/fakeRealtime'
import { jsonReply, mockApi } from './fixtures/vitestApi'

const nowSec = Math.floor(Date.now() / 1000)
const sampleCandles = Array.from({ length: 5 }, (_, i) => ({
  time: nowSec - (5 - i) * 60,
  open: 50000 + i * 10,
  high: 50020 + i * 10,
  low: 49990 + i * 10,
  close: 50010 + i * 10,
  volume: 1,
}))
const sampleOverlayCloses = sampleCandles.map(c => ({ timestamp: c.time * 1000, close: c.close - 5 }))

afterEach(() => {
  vi.restoreAllMocks()
})

describe('useCandleData overlay error and silent background rereads', () => {
  let realtime

  beforeEach(() => {
    realtime = fakeRealtime({ shared: true })
  })

  it('surfaces overlayError on explicit overlay toggle and clears it on retryOverlay', async () => {
    let overlayHealthy = false
    mockApi([
      'GET /api/updown/candles?tf=1m&overlay=false',
      'GET /api/updown/candles?tf=1m',
    ], async (url) => {
      if (url.includes('overlay=false')) {
        return jsonReply({ success: true, candles: { '1m': sampleCandles } })
      }
      if (!overlayHealthy) return jsonReply({}, 503)
      return jsonReply({
        success: true,
        candles: { '1m': sampleCandles },
        overlay: { closes: { '1m': sampleOverlayCloses } },
      })
    })

    let includeOverlay = false
    const { result, rerender } = renderHook(() =>
      useCandleData('coinbase', {
        historyUrl: '/api/updown/candles',
        defaultInterval: '1m',
        includeOverlay,
      }),
    )

    await waitFor(() => expect(result.current.chartData.length).toBe(5))
    expect(result.current.overlayError).toBeNull()

    // Toggle overlay on during a transient 503
    includeOverlay = true
    rerender()

    await waitFor(() => expect(result.current.overlayError).toContain('503'))
    expect(result.current.error).toBeNull()
    expect(result.current.chartData.length).toBe(5)
    expect(result.current.overlayLoading).toBe(false)

    // Retry once the API recovers
    overlayHealthy = true
    act(() => { result.current.retryOverlay() })

    await waitFor(() => expect(result.current.overlayError).toBeNull())
    expect(result.current.overlayCloses).toEqual(sampleOverlayCloses)
    expect(result.current.chartData.length).toBe(5)
  })

  it('keeps WebSocket reconnect rereads silent when they fail', async () => {
    let calls = 0
    mockApi(['GET /api/updown/candles?tf=1m'], async () => {
      calls += 1
      if (calls === 1) {
        return jsonReply({
          success: true,
          candles: { '1m': sampleCandles },
          overlay: { closes: { '1m': sampleOverlayCloses } },
        })
      }
      return jsonReply({}, 503)
    })

    const subscribeTicks = () => () => {}
    const { result } = renderHook(() =>
      useCandleData('coinbase', {
        historyUrl: '/api/updown/candles',
        defaultInterval: '1m',
        includeOverlay: true,
        subscribeTicks,
      }),
    )

    await waitFor(() => expect(result.current.chartData.length).toBe(5))
    expect(calls).toBe(1)

    await act(async () => {
      realtime.reconnect()
    })

    await waitFor(() => expect(calls).toBe(2))
    expect(result.current.overlayError).toBeNull()
    expect(result.current.error).toBeNull()
  })
})

describe('BTCPriceChart fixed-height shell and overlay retry banner', () => {
  it('reserves minHeight matching height + footer during loading, error, and empty states', async () => {
    const pending = Promise.withResolvers()
    mockApi(['GET /api/updown/candles?tf=15m&overlay=false'], () => pending.promise)

    const { container, rerender } = render(
      <BTCPriceChart exchange="coinbase" historyUrl="/api/updown/candles" defaultInterval="15m" height={220} />,
    )

    const loadingShell = screen.getByRole('status').parentElement
    expect(loadingShell.style.minHeight).toBe('242px')

    // Resolve with 1 candle (< 2) -> Waiting for price data... without triggering 5s empty retry
    await act(async () => {
      pending.resolve(jsonReply({ success: true, candles: { '15m': sampleCandles.slice(0, 1) } }))
    })
    const emptyShell = await screen.findByText('Waiting for price data...')
    expect(emptyShell.style.minHeight).toBe('242px')

    // Switch to 1w (height 180) with error -> reserved minHeight 202px
    mockApi(['GET /api/updown/candles?tf=1w&overlay=false'], async () => jsonReply({}, 503))
    rerender(
      <BTCPriceChart exchange="coinbase" historyUrl="/api/updown/candles" defaultInterval="1w" height={180} />,
    )
    const alert = await screen.findByRole('alert')
    expect(alert.parentElement.style.minHeight).toBe('202px')
    expect(container.querySelector('.bg-gray-800')).toBeTruthy()
  })

  it('shows inline overlay warning RetryBanner without hiding primary chart and recovers on Retry', async () => {
    let overlayHealthy = false
    mockApi([
      'GET /api/updown/candles?tf=1m&overlay=false',
      'GET /api/updown/candles?tf=1m',
    ], async (url) => {
      if (url.includes('overlay=false')) {
        return jsonReply({ success: true, candles: { '1m': sampleCandles } })
      }
      if (!overlayHealthy) return jsonReply({}, 503)
      return jsonReply({
        success: true,
        candles: { '1m': sampleCandles },
        overlay: { closes: { '1m': sampleOverlayCloses } },
      })
    })

    const { rerender } = render(
      <BTCPriceChart exchange="coinbase" historyUrl="/api/updown/candles" defaultInterval="1m" height={220} />,
    )

    await waitFor(() => expect(screen.getByText('View chart data')).toBeTruthy())

    rerender(
      <BTCPriceChart
        exchange="coinbase"
        historyUrl="/api/updown/candles"
        defaultInterval="1m"
        height={220}
        overlay={{ label: 'Crypto.com index', stroke: '#94a3b8' }}
      />,
    )

    const warning = await screen.findByRole('alert')
    expect(warning.textContent).toContain('Crypto.com index history unavailable')
    // Primary chart remains visible while overlay warning is shown
    expect(screen.getByText('View chart data')).toBeTruthy()

    overlayHealthy = true
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(screen.getByText('View chart data')).toBeTruthy()
  })
})

describe('CapitalAdjust mid-flight guards', () => {
  it('blocks Escape, Cancel, and rapid double-Enter while saveFundConfig is pending', async () => {
    const saveDeferred = Promise.withResolvers()
    const putMock = vi.fn(() => saveDeferred.promise)
    mockApi(['PUT /api/coinbase/config?pair=BTC-USD'], putMock)

    const fetchConfig = vi.fn()
    const fetchStatus = vi.fn()
    const addToast = vi.fn()
    render(
      <CapitalAdjust
        apy={{ availableCapital: 500, capitalBasis: 1000, maxUsdcDeployed: 1000 }}
        exchange="coinbase"
        pairQuery="?pair=BTC-USD"
        fetchConfig={fetchConfig}
        fetchStatus={fetchStatus}
        addToast={addToast}
      />,
    )

    fireEvent.click(screen.getByTitle('Click to adjust available capital (updates deposited & max)'))
    const input = screen.getByLabelText('Available: $')
    fireEvent.change(input, { target: { value: '750' } })

    // Rapid double-Enter fires only one PUT
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(putMock).toHaveBeenCalledTimes(1)

    // Escape and Cancel are blocked mid-flight
    const cancelBtn = screen.getByRole('button', { name: 'Cancel capital adjustment' })
    expect(cancelBtn.disabled).toBe(true)
    fireEvent.keyDown(input, { key: 'Escape' })
    fireEvent.click(cancelBtn)
    expect(screen.getByLabelText('Available: $')).toBeTruthy()

    await act(async () => {
      saveDeferred.resolve(jsonReply({
        success: true,
        applied: true,
        config: { regime: { depositedCapital: 1250, maxUsdcDeployed: 1250 } },
      }))
    })

    await waitFor(() => expect(screen.queryByLabelText('Available: $')).toBeNull())
    expect(putMock).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(screen.getByTitle('Click to adjust available capital (updates deposited & max)'))
  })
})

describe('FillRecalculation mid-flight guards', () => {
  it('blocks close/Cancel during apply and prevents duplicate API calls on rapid clicks', async () => {
    const previewDeferred = Promise.withResolvers()
    const applyDeferred = Promise.withResolvers()
    const postMock = vi.fn(async (_url, init) => {
      const body = JSON.parse(init.body)
      return body.apply ? applyDeferred.promise : previewDeferred.promise
    })
    mockApi(['POST /api/coinbase/regime/recalculate?pair=BTC-USD'], postMock)

    const fetchStatus = vi.fn()
    const fetchFills = vi.fn()
    render(
      <FillRecalculation
        asset="BTC"
        exchange="coinbase"
        pairQuery="?pair=BTC-USD"
        quoteCurrency="USD"
        fetchStatus={fetchStatus}
        fetchFills={fetchFills}
      />,
    )

    const calcBtn = screen.getByRole('button', { name: 'Recalculate from Fills' })
    fireEvent.click(calcBtn)
    fireEvent.click(calcBtn)
    expect(postMock).toHaveBeenCalledTimes(1)
    expect(calcBtn.getAttribute('aria-busy')).toBe('true')

    await act(async () => {
      previewDeferred.resolve(jsonReply({
        success: true,
        orphansFixed: 1,
        changes: {
          cyclesCompleted: { before: 1, after: 2 },
          realizedPnL: { before: 10, after: 20 },
          realizedAssetPnL: { before: 0.001, after: 0.002 },
          cycleBuys: { before: 2, after: 3 },
        },
      }))
    })

    const applyBtn = await screen.findByRole('button', { name: 'Apply Changes' })
    fireEvent.click(applyBtn)
    fireEvent.click(applyBtn)
    expect(postMock).toHaveBeenCalledTimes(2)
    expect(applyBtn.getAttribute('aria-busy')).toBe('true')

    const closeBtn = screen.getByRole('button', { name: 'Close recalculate preview' })
    const cancelBtn = screen.getByRole('button', { name: 'Cancel' })
    expect(closeBtn.disabled).toBe(true)
    expect(cancelBtn.disabled).toBe(true)
    fireEvent.click(closeBtn)
    fireEvent.click(cancelBtn)
    expect(screen.getByText('Recalculate Preview')).toBeTruthy()

    await act(async () => {
      applyDeferred.resolve(jsonReply({ success: true }))
    })

    await waitFor(() => expect(screen.queryByText('Recalculate Preview')).toBeNull())
    expect(fetchStatus).toHaveBeenCalledTimes(1)
    expect(fetchFills).toHaveBeenCalledTimes(1)
  })

  it('surfaces error toasts on API and network failures and releases the lock for retries', async () => {
    let attempt = 0
    const postMock = vi.fn(async () => {
      attempt += 1
      if (attempt === 1) return jsonReply({ success: false, error: 'Engine busy' }, 500)
      if (attempt === 2) throw new Error('Offline')
      return jsonReply({
        success: true,
        orphansFixed: 0,
        changes: {
          cyclesCompleted: { before: 1, after: 1 },
          realizedPnL: { before: 10, after: 10 },
          realizedAssetPnL: { before: 0, after: 0 },
          cycleBuys: { before: 1, after: 1 },
        },
      })
    })
    mockApi(['POST /api/coinbase/regime/recalculate?pair=BTC-USD'], postMock)

    const addToast = vi.fn()
    render(
      <FillRecalculation
        asset="BTC"
        exchange="coinbase"
        pairQuery="?pair=BTC-USD"
        quoteCurrency="USD"
        addToast={addToast}
      />,
    )

    const calcBtn = screen.getByRole('button', { name: 'Recalculate from Fills' })
    fireEvent.click(calcBtn)
    await waitFor(() => expect(addToast).toHaveBeenCalledTimes(1))
    expect(addToast).toHaveBeenLastCalledWith({
      type: 'error',
      title: 'Recalculate failed — Coinbase / BTC-USD',
      message: 'Engine busy. The request may have been applied; refresh status before retrying.',
    })
    expect(calcBtn.getAttribute('aria-busy')).not.toBe('true')

    fireEvent.click(calcBtn)
    await waitFor(() => expect(addToast).toHaveBeenCalledTimes(2))
    expect(addToast).toHaveBeenLastCalledWith({
      type: 'error',
      title: 'Recalculate failed — Coinbase / BTC-USD',
      message: 'Offline. The request may have reached the server; refresh status before retrying.',
    })
    expect(calcBtn.getAttribute('aria-busy')).not.toBe('true')

    fireEvent.click(calcBtn)
    expect(await screen.findByText('Recalculate Preview')).toBeTruthy()
    expect(postMock).toHaveBeenCalledTimes(3)
  })

  it('keeps recalculating locked until post-apply fetchStatus and fetchFills settle', async () => {
    const statusDeferred = Promise.withResolvers()
    const fillsDeferred = Promise.withResolvers()
    const postMock = vi.fn(async (_url, init) => {
      const body = JSON.parse(init.body)
      if (!body.apply) {
        return jsonReply({
          success: true,
          orphansFixed: 0,
          changes: {
            cyclesCompleted: { before: 1, after: 2 },
            realizedPnL: { before: 10, after: 20 },
            realizedAssetPnL: { before: 0, after: 0 },
            cycleBuys: { before: 1, after: 2 },
          },
        })
      }
      return jsonReply({ success: true })
    })
    mockApi(['POST /api/coinbase/regime/recalculate?pair=BTC-USD'], postMock)

    const fetchStatus = vi.fn(() => statusDeferred.promise)
    const fetchFills = vi.fn(() => fillsDeferred.promise)
    render(
      <FillRecalculation
        asset="BTC"
        exchange="coinbase"
        pairQuery="?pair=BTC-USD"
        quoteCurrency="USD"
        fetchStatus={fetchStatus}
        fetchFills={fetchFills}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Recalculate from Fills' }))
    const applyBtn = await screen.findByRole('button', { name: 'Apply Changes' })
    fireEvent.click(applyBtn)

    await waitFor(() => expect(screen.queryByText('Recalculate Preview')).toBeNull())
    const calcBtn = screen.getByRole('button', { name: 'Calculating...' })
    expect(calcBtn.getAttribute('aria-busy')).toBe('true')
    fireEvent.click(calcBtn)
    expect(postMock).toHaveBeenCalledTimes(2)

    await act(async () => {
      statusDeferred.resolve()
      fillsDeferred.resolve()
    })

    await waitFor(() => expect(screen.getByRole('button', { name: 'Recalculate from Fills' }).getAttribute('aria-busy')).not.toBe('true'))
    expect(fetchStatus).toHaveBeenCalledTimes(1)
    expect(fetchFills).toHaveBeenCalledTimes(1)
  })
})

describe('AIProviders sample locks and card action spinners', () => {
  it('disables Load Samples and Load Sample Providers while loadingSamples is true', async () => {
    const samplesDeferred = Promise.withResolvers()
    let samplesCalls = 0
    mockApi([
      'GET /api/providers',
      'GET /api/providers/samples',
    ], async (url) => {
      if (url === '/api/providers') return jsonReply({ providers: [], activeProvider: null })
      samplesCalls += 1
      return samplesDeferred.promise
    })

    renderWithToasts(<AIProviders />)
    expect(await screen.findByText('No providers configured.')).toBeTruthy()

    const headerBtn = screen.getByRole('button', { name: 'Load Samples' })
    const emptyBtn = screen.getByRole('button', { name: 'Load Sample Providers' })
    fireEvent.click(emptyBtn)

    await waitFor(() => expect(headerBtn.getAttribute('aria-disabled')).toBe('true'))
    expect(headerBtn.getAttribute('aria-busy')).toBe('true')
    expect(emptyBtn.getAttribute('aria-disabled')).toBe('true')
    expect(emptyBtn.getAttribute('aria-busy')).toBe('true')

    fireEvent.click(headerBtn)
    fireEvent.click(emptyBtn)
    expect(samplesCalls).toBe(1)

    await act(async () => {
      samplesDeferred.resolve(jsonReply({ providers: [] }))
    })
    await waitFor(() => expect(headerBtn.getAttribute('aria-disabled')).toBeNull())
  })

  it('shows Button loading spinners on Refresh, Disable, Set Default, and Delete while pending', async () => {
    const refreshDeferred = Promise.withResolvers()
    const toggleDeferred = Promise.withResolvers()
    const activeDeferred = Promise.withResolvers()
    const deleteDeferred = Promise.withResolvers()

    mockApi([
      'GET /api/providers',
      'POST /api/providers/p2/refresh-models',
      'PUT /api/providers/p2',
      'PUT /api/providers/active',
      'DELETE /api/providers/p2',
    ], async (url, init = {}) => {
      if (url === '/api/providers') {
        return jsonReply({
          providers: [
            { id: 'p1', name: 'Primary API', type: 'api', enabled: true, endpoint: 'https://p1.example.com' },
            { id: 'p2', name: 'Secondary API', type: 'api', enabled: true, endpoint: 'https://p2.example.com' },
          ],
          activeProvider: 'p1',
        })
      }
      if (url === '/api/providers/p2/refresh-models') return refreshDeferred.promise
      if (url === '/api/providers/p2' && init.method === 'PUT') return toggleDeferred.promise
      if (url === '/api/providers/active') return activeDeferred.promise
      if (url === '/api/providers/p2' && init.method === 'DELETE') return deleteDeferred.promise
      return jsonReply({})
    })

    renderWithToasts(<AIProviders />)
    await screen.findByText('Secondary API')

    const refreshButtons = screen.getAllByRole('button', { name: /^Refresh models for / })
    const disableButtons = screen.getAllByRole('button', { name: /^Disable / })
    const setDefaultBtn = screen.getByRole('button', { name: 'Set Default for Secondary API' })
    const deleteButtons = screen.getAllByRole('button', { name: /^Delete / })

    fireEvent.click(refreshButtons[1])
    expect(refreshButtons[1].getAttribute('aria-busy')).toBe('true')
    expect(refreshButtons[1].getAttribute('aria-disabled')).toBe('true')

    fireEvent.click(disableButtons[1])
    expect(disableButtons[1].getAttribute('aria-busy')).toBe('true')
    expect(disableButtons[1].getAttribute('aria-disabled')).toBe('true')

    fireEvent.click(setDefaultBtn)
    expect(setDefaultBtn.getAttribute('aria-busy')).toBe('true')
    expect(setDefaultBtn.getAttribute('aria-disabled')).toBe('true')

    fireEvent.click(deleteButtons[1])
    const confirmDelete = await screen.findByRole('button', { name: 'Delete provider' })
    fireEvent.click(confirmDelete)
    await waitFor(() => expect(deleteButtons[1].getAttribute('aria-busy')).toBe('true'))
    expect(deleteButtons[1].getAttribute('aria-disabled')).toBe('true')

    await act(async () => {
      refreshDeferred.resolve(new Response(null, { status: 204 }))
      toggleDeferred.resolve(new Response(null, { status: 204 }))
      activeDeferred.resolve(new Response(null, { status: 204 }))
      deleteDeferred.resolve(new Response(null, { status: 204 }))
    })
  })
})
