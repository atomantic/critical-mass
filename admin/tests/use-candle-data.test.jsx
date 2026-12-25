import { useCallback, useEffect, useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import useCandleData, { evictOldest } from '../src/hooks/useCandleData'
import { fakeRealtime } from './fixtures/fakeRealtime'
import { mockApi } from './fixtures/vitestApi'

// Charts with live ticks watch the shared socket for reconnects.
beforeEach(() => { fakeRealtime({ shared: true }) })

afterEach(() => {
  vi.restoreAllMocks()
})

const HISTORY_URL = '/api/updown/candles'

const makeFetchMock = (candlesMap = {}) => vi.fn(async (url, opts) => {
  if (opts?.signal?.aborted) {
    const err = new Error('The operation was aborted')
    err.name = 'AbortError'
    throw err
  }
  return Response.json({
      success: true,
      candles: candlesMap,
    }, { headers: new Headers({ 'content-type': 'application/json' }) })
})

// Dispatch simulated prices through the same subscription used by the UpDown chart.
function useCandleDataWithTicks(exchange, price, timestamp, options) {
  const onTick = useRef(null)
  const subscribeTicks = useCallback(listener => {
    onTick.current = listener
    return () => { onTick.current = null }
  }, [])
  const data = useCandleData(exchange, { historyUrl: HISTORY_URL, ...options, subscribeTicks })
  useEffect(() => {
    if (price != null) onTick.current?.({ price, timestamp })
  }, [price, timestamp])
  return data
}

describe('useCandleData display limit and live candle preservation', () => {
  it('ignores invalid prices without corrupting live candle extrema', async () => {
    mockApi(['GET /api/updown/candles?tf=1m'], makeFetchMock({ '1m': [
      { timestamp: 0, open: 100, high: 105, low: 95, close: 100, volume: 10 },
    ] }))
    let props = { tickPrice: null, tickTimestamp: null }
    const { result, rerender } = renderHook(() =>
      useCandleDataWithTicks('coinbase', props.tickPrice, props.tickTimestamp, { defaultInterval: '1m' })
    )
    await vi.waitFor(() => expect(result.current.chartData.length).toBe(1))

    props = { tickPrice: 110, tickTimestamp: 60_000 }; rerender()
    for (const tickPrice of [0, -1, NaN, Infinity]) {
      props = { tickPrice, tickTimestamp: 60_010 }; rerender()
    }
    props = { tickPrice: 120, tickTimestamp: 120_000 }; rerender()

    expect(result.current.chartData.find(c => c.time === 60_000)).toMatchObject({
      high: 110, low: 110, price: 110,
    })
  })

  it('retains all relevant completed live candles when maxBucketsOverride changes (Auto/100/300)', async () => {
    const historical = [
      { timestamp: 0, open: 100, high: 105, low: 95, close: 100, volume: 10 },
    ]
    const fetchMock = makeFetchMock({ '1m': historical })
    mockApi(['GET /api/updown/candles?tf=1m'], fetchMock)

    let props = {
      exchange: 'coinbase',
      tickPrice: null,
      tickTimestamp: null,
      options: { defaultInterval: '1m', maxBucketsOverride: null },
    }

    const { result, rerender } = renderHook(() =>
      useCandleDataWithTicks(props.exchange, props.tickPrice, props.tickTimestamp, props.options)
    )

    // Wait for initial historical fetch to populate
    await vi.waitFor(() => expect(result.current.chartData.length).toBe(1))
    expect(result.current.chartData[0].price).toBe(100)

    // First live tick in next minute bucket (t=60_000)
    props = {
      ...props,
      tickPrice: 110,
      tickTimestamp: 60_000,
    }
    rerender()

    // Second live tick in next minute bucket (t=120_000) — completes t=60_000 bucket
    props = {
      ...props,
      tickPrice: 120,
      tickTimestamp: 120_000,
    }
    rerender()

    // All three candles (t=0, 60_000, 120_000) should be present
    expect(result.current.chartData.length).toBe(3)
    expect(result.current.chartData.map(c => c.price)).toEqual([100, 110, 120])

    // Increase maxBucketsOverride to 100
    props = {
      ...props,
      options: { ...props.options, maxBucketsOverride: 100 },
    }
    rerender()

    // Completed live candle (110) and latest candle (120) must be retained
    expect(result.current.chartData.length).toBe(3)
    expect(result.current.chartData.map(c => c.price)).toEqual([100, 110, 120])

    // Increase maxBucketsOverride to 300
    props = {
      ...props,
      options: { ...props.options, maxBucketsOverride: 300 },
    }
    rerender()

    expect(result.current.chartData.length).toBe(3)
    expect(result.current.chartData.map(c => c.price)).toEqual([100, 110, 120])

    // Return to Auto (null)
    props = {
      ...props,
      options: { ...props.options, maxBucketsOverride: null },
    }
    rerender()

    expect(result.current.chartData.length).toBe(3)
    expect(result.current.chartData.map(c => c.price)).toEqual([100, 110, 120])

    // Verify no redundant history fetch occurred during display limit changes
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('preserves current-bucket high/low and close when changing display count/range', async () => {
    const historical = [
      { timestamp: 0, open: 100, high: 105, low: 95, close: 100, volume: 10 },
    ]
    mockApi(['GET /api/updown/candles?tf=1m'], makeFetchMock({ '1m': historical }))

    let props = {
      exchange: 'coinbase',
      tickPrice: null,
      tickTimestamp: null,
      options: { defaultInterval: '1m', maxBucketsOverride: null },
    }

    const { result, rerender } = renderHook(() =>
      useCandleDataWithTicks(props.exchange, props.tickPrice, props.tickTimestamp, props.options)
    )

    await vi.waitFor(() => expect(result.current.chartData.length).toBe(1))

    // Multiple ticks in current bucket (t=60_000) establishing high, low, close
    props = { ...props, tickPrice: 110, tickTimestamp: 60_000 }; rerender()
    props = { ...props, tickPrice: 125, tickTimestamp: 60_010 }; rerender()
    props = { ...props, tickPrice: 105, tickTimestamp: 60_020 }; rerender()
    props = { ...props, tickPrice: 118, tickTimestamp: 60_030 }; rerender()

    // Change display count to 100 — syncs projection
    props = { ...props, options: { ...props.options, maxBucketsOverride: 100 } }
    rerender()

    const currentAfter100 = result.current.chartData.find(c => c.time === 60_000)
    expect(currentAfter100).toBeTruthy()
    expect(currentAfter100.high).toBe(125)
    expect(currentAfter100.low).toBe(105)
    expect(currentAfter100.price).toBe(118)

    // Change display count to 300
    props = { ...props, options: { ...props.options, maxBucketsOverride: 300 } }
    rerender()

    const currentAfter300 = result.current.chartData.find(c => c.time === 60_000)
    expect(currentAfter300.high).toBe(125)
    expect(currentAfter300.low).toBe(105)
    expect(currentAfter300.price).toBe(118)

    // Change display count back to Auto (null)
    props = { ...props, options: { ...props.options, maxBucketsOverride: null } }
    rerender()

    const currentAfterAuto = result.current.chartData.find(c => c.time === 60_000)
    expect(currentAfterAuto.high).toBe(125)
    expect(currentAfterAuto.low).toBe(105)
    expect(currentAfterAuto.price).toBe(118)
  })

  it('does not replace newer live observations with older values on late historical reply', async () => {
    let resolveFetch
    const delayedFetch = new Promise(resolve => { resolveFetch = resolve })
    mockApi(['GET /api/updown/candles?tf=1m'], () => delayedFetch)

    let props = {
      exchange: 'coinbase',
      tickPrice: null,
      tickTimestamp: null,
      options: { defaultInterval: '1m', maxBucketsOverride: 60 },
    }

    const { result, rerender } = renderHook(() =>
      useCandleDataWithTicks(props.exchange, props.tickPrice, props.tickTimestamp, props.options)
    )

    // Deliver live tick before history arrives
    props = { ...props, tickPrice: 115, tickTimestamp: 60_000 }; rerender()
    props = { ...props, tickPrice: 120, tickTimestamp: 60_010 }; rerender() // high: 120
    props = { ...props, tickPrice: 112, tickTimestamp: 60_020 }; rerender() // low: 112, close: 112

    // Now resolve delayed historical response with older close=105, high=110, low=95
    await act(async () => {
      resolveFetch(Response.json({
          success: true,
          candles: {
            '1m': [
              { timestamp: 0, open: 100, high: 102, low: 98, close: 100, volume: 5 },
              { timestamp: 60_000, open: 100, high: 110, low: 95, close: 105, volume: 10 },
            ],
          },
        }, { headers: new Headers({ 'content-type': 'application/json' }) }))
    })

    await vi.waitFor(() => expect(result.current.isLoading).toBe(false))

    const liveBucket = result.current.chartData.find(c => c.time === 60_000)
    expect(liveBucket).toBeTruthy()
    // Extrema are merged
    expect(liveBucket.high).toBe(120) // Math.max(120, 110)
    expect(liveBucket.low).toBe(95)   // Math.min(112, 95)
    // Newer live close (112) is preserved, not replaced by historical close (105)
    expect(liveBucket.price).toBe(112)
  })

  it('keeps timeframe/endpoint changes isolated without mixing instruments or candle widths', async () => {
    const fetchMock = vi.fn(async (url) => {
      if (url === `${HISTORY_URL}?tf=1m`) {
        return Response.json({
            success: true,
            candles: {
              '1m': [{ timestamp: 60_000, open: 100, high: 101, low: 99, close: 100 }],
            },
          }, { headers: new Headers({ 'content-type': 'application/json' }) })
      }
      if (url === `${HISTORY_URL}?tf=5m`) {
        return Response.json({
            success: true,
            candles: {
              '5m': [{ timestamp: 300_000, open: 500, high: 505, low: 495, close: 500 }],
            },
          }, { headers: new Headers({ 'content-type': 'application/json' }) })
      }
      if (url === '/api/test/alternate-history?tf=5m') {
        return Response.json({
            success: true,
            candles: {
              '5m': [{ timestamp: 300_000, open: 700, high: 710, low: 690, close: 700 }],
            },
          }, { headers: new Headers({ 'content-type': 'application/json' }) })
      }
    })
    mockApi([
      'GET /api/updown/candles?tf=1m',
      'GET /api/updown/candles?tf=5m',
      'GET /api/test/alternate-history?tf=5m',
    ], fetchMock)

    let props = {
      exchange: 'coinbase',
      tickPrice: null,
      tickTimestamp: null,
      options: { defaultInterval: '1m', maxBucketsOverride: null },
    }

    const { result, rerender } = renderHook(() =>
      useCandleDataWithTicks(props.exchange, props.tickPrice, props.tickTimestamp, props.options)
    )

    await vi.waitFor(() => expect(result.current.chartData.length).toBe(1))
    expect(result.current.chartData[0].price).toBe(100)

    // Switch interval to 5m
    props = { ...props, options: { ...props.options, defaultInterval: '5m' } }
    rerender()

    await vi.waitFor(() => {
      expect(result.current.chartData.length).toBe(1)
      expect(result.current.chartData[0].price).toBe(500)
    })
    // 1m candle (100) must not be mixed with 5m candle (500)
    expect(result.current.chartData.map(c => c.price)).toEqual([500])

    // Switch to a different candle history endpoint.
    props = {
      ...props,
      options: { historyUrl: '/api/test/alternate-history', defaultInterval: '5m', maxBucketsOverride: null },
    }
    rerender()

    await vi.waitFor(() => {
      expect(result.current.chartData.length).toBe(1)
      expect(result.current.chartData[0].price).toBe(700)
    })
    expect(result.current.chartData.map(c => c.price)).toEqual([700])
  })

  it('keeps Heikin Ashi and indicators aligned with the retained OHLC sequence and bounds retention', async () => {
    // Generate 40 historical candles
    const historical = Array.from({ length: 40 }, (_, i) => ({
      timestamp: i * 60_000,
      open: 100 + i,
      high: 105 + i,
      low: 95 + i,
      close: 102 + i,
      volume: 100,
    }))
    mockApi(['GET /api/updown/candles?tf=1m'], makeFetchMock({ '1m': historical }))

    const { result } = renderHook(() =>
      useCandleData('coinbase', { historyUrl: HISTORY_URL, defaultInterval: '1m', maxBucketsOverride: 30 })
    )

    await vi.waitFor(() => expect(result.current.chartData.length).toBe(30))

    // Every displayed candle should have aligned HA values and indicator values where defined
    const latest = result.current.chartData[result.current.chartData.length - 1]
    expect(latest.haOpen).not.toBeNull()
    expect(latest.haClose).not.toBeNull()
    expect(latest.haHigh).not.toBeNull()
    expect(latest.haLow).not.toBeNull()
    expect(latest.bollingerUpper).not.toBeNull()
    expect(latest.rsi).toBeNull()
    expect(latest.atomokuConv).toBeNull()
  })

  it('updates UI projection immediately when display limits change without waiting for a new live tick', async () => {
    const historical = Array.from({ length: 20 }, (_, i) => ({
      timestamp: i * 60_000,
      open: 100 + i,
      high: 105 + i,
      low: 95 + i,
      close: 102 + i,
    }))
    mockApi(['GET /api/updown/candles?tf=1m'], makeFetchMock({ '1m': historical }))

    let props = {
      exchange: 'coinbase',
      tickPrice: null,
      tickTimestamp: null,
      options: { defaultInterval: '1m', maxBucketsOverride: 5 },
    }

    const { result, rerender } = renderHook(() =>
      useCandleDataWithTicks(props.exchange, props.tickPrice, props.tickTimestamp, props.options)
    )

    await vi.waitFor(() => expect(result.current.chartData.length).toBe(5))

    // Expand projection to 15 without delivering any new live tick
    props = {
      ...props,
      options: { ...props.options, maxBucketsOverride: 15 },
    }
    rerender()

    // Immediately shows 15 candles
    expect(result.current.chartData.length).toBe(15)
  })

  it('aggregates historical volume across multiple candles mapping to the same bucket and replaces on refresh', async () => {
    // Two historical candles falling into the same 5m bucket (t=0..300_000)
    const historical = [
      { timestamp: 0, open: 100, high: 105, low: 95, close: 102, volume: 40 },
      { timestamp: 60_000, open: 102, high: 108, low: 101, close: 106, volume: 60 },
    ]
    mockApi(['GET /api/updown/candles?tf=5m'], makeFetchMock({ '5m': historical }))

    const { result } = renderHook(() =>
      useCandleData('coinbase', { historyUrl: HISTORY_URL, defaultInterval: '5m', maxBucketsOverride: 10 })
    )

    await vi.waitFor(() => expect(result.current.chartData.length).toBe(1))

    const bucket = result.current.chartData[0]
    expect(bucket.volume).toBe(100) // 40 + 60
    expect(bucket.open).toBe(100)
    expect(bucket.high).toBe(108)
    expect(bucket.low).toBe(95)
    expect(bucket.price).toBe(106)
    // VWAP calculation uses aggregated volume (100)
    expect(bucket.vwap).not.toBeNull()
  })

  it('allows a newer finalized historical response to update completed candle close after live ticks stop', async () => {
    const historicalInitial = [
      { timestamp: 0, open: 100, high: 105, low: 95, close: 100, volume: 10 },
    ]
    let fetchCount = 0
    mockApi(['GET /api/updown/candles?tf=1m'], async () => {
      fetchCount++
      if (fetchCount === 1) {
        return Response.json({ success: true, candles: { '1m': historicalInitial } }, { headers: new Headers({ 'content-type': 'application/json' }) })
      }
      // On retry/refresh after live ticks stop:
      // Finalized candle for t=60_000 closed at 118 (whereas last live tick was 115)
      return Response.json({
          success: true,
          candles: {
            '1m': [
              { timestamp: 0, open: 100, high: 105, low: 95, close: 100, volume: 10 },
              { timestamp: 60_000, open: 100, high: 120, low: 95, close: 118, volume: 25 },
            ],
          },
        }, { headers: new Headers({ 'content-type': 'application/json' }) })
    })

    let props = {
      exchange: 'coinbase',
      tickPrice: null,
      tickTimestamp: null,
      options: { defaultInterval: '1m', maxBucketsOverride: 10 },
    }

    const { result, rerender } = renderHook(() =>
      useCandleDataWithTicks(props.exchange, props.tickPrice, props.tickTimestamp, props.options)
    )

    await vi.waitFor(() => expect(result.current.chartData.length).toBe(1))

    // Live tick at t=60_000 with price 115
    props = { ...props, tickPrice: 115, tickTimestamp: 60_000 }; rerender()

    // Move to next bucket (t=120_000) so t=60_000 is completed
    props = { ...props, tickPrice: 130, tickTimestamp: 120_000 }; rerender()

    const bucket60kBefore = result.current.chartData.find(c => c.time === 60_000)
    expect(bucket60kBefore.price).toBe(115)

    // Stop live ticks, trigger retry (refresh)
    props = { ...props, tickPrice: null, tickTimestamp: null }; rerender()
    act(() => {
      result.current.retry()
    })

    // The newer finalized historical close (118) should now update the completed candle
    await vi.waitFor(() => {
      const bucket60kAfter = result.current.chartData.find(c => c.time === 60_000)
      expect(bucket60kAfter.price).toBe(118)
    })
  })

  it('preserves live close for unfinished source candles even if refresh occurs after live ticks', async () => {
    let fetchCount = 0
    mockApi(['GET /api/updown/candles?tf=1m'], async () => {
      fetchCount++
      if (fetchCount === 1) {
        return Response.json({
            success: true,
            candles: {
              '1m': [{ timestamp: 0, open: 100, high: 105, low: 95, close: 100, volume: 10 }],
            },
          }, { headers: new Headers({ 'content-type': 'application/json' }) })
      }
      return Response.json({
          success: true,
          candles: {
            '1m': [
              { timestamp: 0, open: 100, high: 105, low: 95, close: 100, volume: 10 },
              // Stale server snapshot for current unfinished candle at t=60_000
              { timestamp: 60_000, open: 100, high: 110, low: 95, close: 105, volume: 15 },
            ],
          },
        }, { headers: new Headers({ 'content-type': 'application/json' }) })
    })

    let props = {
      exchange: 'coinbase',
      tickPrice: null,
      tickTimestamp: null,
      options: { defaultInterval: '1m', maxBucketsOverride: 10 },
    }

    const { result, rerender } = renderHook(() =>
      useCandleDataWithTicks(props.exchange, props.tickPrice, props.tickTimestamp, props.options)
    )

    await vi.waitFor(() => expect(result.current.chartData.length).toBe(1))

    // Deliver live tick for candle t=60_000 at t=60_010 (candle is unfinished: 60_010 < 120_000)
    props = { ...props, tickPrice: 125, tickTimestamp: 60_010 }; rerender()

    const bucketBefore = result.current.chartData.find(c => c.time === 60_000)
    expect(bucketBefore.price).toBe(125)

    // Trigger refresh while candle is still unfinished (latest tick is at 60_010)
    props = { ...props, tickPrice: null, tickTimestamp: null }; rerender()
    act(() => {
      result.current.retry()
    })

    await vi.waitFor(() => expect(fetchCount).toBe(2))

    // The unfinished candle must preserve its live tick close (125), not overwritten by stale server close (105)
    const bucketDuring = result.current.chartData.find(c => c.time === 60_000)
    expect(bucketDuring.price).toBe(125)
  })

  it('preserves live close when refresh was requested during an unfinished candle even if reply arrives after next candle opens', async () => {
    let resolveRefreshFetch
    let fetchCount = 0
    mockApi(['GET /api/updown/candles?tf=1m'], async () => {
      fetchCount++
      if (fetchCount === 1) {
        return Response.json({
            success: true,
            candles: {
              '1m': [{ timestamp: 0, open: 100, high: 105, low: 95, close: 100, volume: 10 }],
            },
          }, { headers: new Headers({ 'content-type': 'application/json' }) })
      }
      return new Promise(res => {
        resolveRefreshFetch = () => res(Response.json({
            success: true,
            candles: {
              '1m': [
                { timestamp: 0, open: 100, high: 105, low: 95, close: 100, volume: 10 },
                // Stale server snapshot taken while candle was unfinished
                { timestamp: 60_000, open: 100, high: 125, low: 95, close: 105, volume: 15 },
              ],
            },
          }, { headers: new Headers({ 'content-type': 'application/json' }) }))
      })
    })

    let props = {
      exchange: 'coinbase',
      tickPrice: null,
      tickTimestamp: null,
      options: { defaultInterval: '1m', maxBucketsOverride: 10 },
    }

    const { result, rerender } = renderHook(() =>
      useCandleDataWithTicks(props.exchange, props.tickPrice, props.tickTimestamp, props.options)
    )

    await vi.waitFor(() => expect(result.current.chartData.length).toBe(1))

    // Deliver live tick for candle t=60_000 with price 125 at t=60_020
    props = { ...props, tickPrice: 125, tickTimestamp: 60_020 }; rerender()

    // Refresh is requested while candle t=60_000 is still unfinished (requestTime = 60_020 < 120_000)
    props = { ...props, tickPrice: null, tickTimestamp: null }; rerender()
    act(() => {
      result.current.retry()
    })

    // Now, while the refresh fetch is still in flight, next candle opens with tick at t=120_000
    props = { ...props, tickPrice: 130, tickTimestamp: 120_000 }; rerender()

    // Now the delayed refresh response finally arrives
    await act(async () => {
      resolveRefreshFetch()
    })

    await vi.waitFor(() => expect(result.current.isLoading).toBe(false))

    // The live close of 125 for candle 60_000 must NOT be overwritten by the pre-completion snapshot (105)
    const bucket60k = result.current.chartData.find(c => c.time === 60_000)
    expect(bucket60k.price).toBe(125)
  })

  it('does not overwrite finalized historical close when display dependencies change without new tick', async () => {
    let fetchCount = 0
    mockApi(['GET /api/updown/candles?tf=1m'], async () => {
      fetchCount++
      if (fetchCount === 1) {
        return Response.json({
            success: true,
            candles: {
              '1m': [{ timestamp: 0, open: 100, high: 105, low: 95, close: 100, volume: 10 }],
            },
          }, { headers: new Headers({ 'content-type': 'application/json' }) })
      }
      return Response.json({
          success: true,
          candles: {
            '1m': [
              { timestamp: 0, open: 100, high: 105, low: 95, close: 100, volume: 10 },
              // Finalized candle for t=60_000 closed at 118
              { timestamp: 60_000, open: 100, high: 120, low: 95, close: 118, volume: 20 },
            ],
          },
        }, { headers: new Headers({ 'content-type': 'application/json' }) })
    })

    let props = {
      exchange: 'coinbase',
      tickPrice: null,
      tickTimestamp: null,
      options: { defaultInterval: '1m', maxBucketsOverride: 10 },
    }

    const { result, rerender } = renderHook(() =>
      useCandleDataWithTicks(props.exchange, props.tickPrice, props.tickTimestamp, props.options)
    )

    await vi.waitFor(() => expect(result.current.chartData.length).toBe(1))

    // Deliver live tick for candle t=60_000 with price 115
    props = { ...props, tickPrice: 115, tickTimestamp: 60_000 }; rerender()

    // Move to next bucket (t=120_000) so candle t=60_000 is completed
    props = { ...props, tickPrice: 130, tickTimestamp: 120_000 }; rerender()

    // Stop live ticks, trigger refresh
    props = { ...props, tickPrice: null, tickTimestamp: null }; rerender()
    act(() => {
      result.current.retry()
    })

    // The newer finalized historical close (118) updates completed candle t=60_000
    await vi.waitFor(() => {
      const bucket60k = result.current.chartData.find(c => c.time === 60_000)
      expect(bucket60k.price).toBe(118)
    })

    // Now, change display limit without any new tick observation arriving
    props = { ...props, options: { ...props.options, maxBucketsOverride: 20 } }; rerender()

    // Changing display limit must NOT replay any previous tick onto candle t=60_000
    const bucket60kAfter = result.current.chartData.find(c => c.time === 60_000)
    expect(bucket60kAfter.price).toBe(118)
  })
})

describe('silent history re-reads', () => {
  // Bucket 600_000 is open at load; history holds the closed 540_000 candle.
  const bar = (timestamp, close, volume) => ({ timestamp, open: close, high: close + 5, low: close - 5, close, volume })
  const answer = candles => Response.json({ success: true, candles: { '1m': candles } })

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(605_000)
  })
  afterEach(() => { vi.useRealTimers() })

  const mount = async (fetchMock) => {
    const realtime = fakeRealtime({ shared: true })
    mockApi(['GET /api/updown/candles?tf=1m'], fetchMock)
    const loading = []
    const view = renderHook(tick => {
      const data = useCandleDataWithTicks('coinbase', tick?.price, tick?.timestamp, { defaultInterval: '1m' })
      loading.push(data.isLoading)
      return data
    }, { initialProps: null })
    await act(async () => {})
    const tick = async (price, timestamp) => {
      vi.setSystemTime(timestamp)
      view.rerender({ price, timestamp })
      await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    }
    return { ...view, realtime, tick, loading }
  }

  it('re-reads once per new bucket, filling volume and VWAP without a loading state', async () => {
    const fetchMock = vi.fn()
      .mockImplementationOnce(async () => answer([bar(540_000, 100, 10)]))
      .mockImplementation(async () => answer([bar(540_000, 100, 10), bar(600_000, 200, 30)]))
    const { result, tick, loading } = await mount(fetchMock)
    const settled = loading.length

    await tick(150, 610_000) // still the bucket the load was made in
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const before = result.current.chartData.find(c => c.time === 600_000)
    expect(before.volume).toBe(0)
    expect(before.vwap).toBe(100)

    await tick(200, 661_000)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const closed = result.current.chartData.find(c => c.time === 600_000)
    expect(closed.volume).toBe(30)
    // typical price keeps the live low of 150: (205 + 150 + 200) / 3 = 185
    expect(closed.vwap).toBe(163.75)

    await tick(201, 670_000)
    await tick(199, 659_000) // late tick from the previous bucket
    await tick(202, 680_000)
    expect(fetchMock).toHaveBeenCalledTimes(2)

    await tick(203, 721_000)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(loading.slice(settled)).not.toContain(true)
  })

  it('re-reads once on reconnect and stays silent when a re-read fails', async () => {
    const fetchMock = vi.fn()
      .mockImplementationOnce(async () => answer([bar(540_000, 100, 10)]))
      .mockImplementation(async () => Response.json({ error: 'down' }, { status: 500 }))
    const { result, realtime, tick } = await mount(fetchMock)

    await act(async () => { realtime.reconnect() })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await tick(150, 610_000)
    expect(fetchMock).toHaveBeenCalledTimes(2)

    await tick(160, 661_000)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(result.current.error).toBeNull()
    expect(result.current.isLoading).toBe(false)
    expect(result.current.chartData[0].price).toBe(100)

    // A reconnect in a new bucket leaves that bucket's delayed read in place.
    vi.setSystemTime(721_000)
    await act(async () => { realtime.reconnect() })
    await tick(170, 722_000)
    expect(fetchMock).toHaveBeenCalledTimes(5)
  })

  it('ignores a slow initial read that fails after a newer re-read succeeded', async () => {
    let failFirst
    const fetchMock = vi.fn()
      .mockImplementationOnce(() => new Promise(resolve => { failFirst = resolve }))
      .mockImplementation(async () => answer([bar(540_000, 100, 10)]))
    const { result, tick } = await mount(fetchMock)

    await tick(150, 601_000) // a first tick, in the load's own bucket
    await tick(160, 661_000)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(result.current.isLoading).toBe(false)
    await act(async () => { failFirst(Response.json({ error: 'down' }, { status: 500 })) })
    expect(result.current.error).toBeNull()
  })
})

it('shares one history read and one missing-timeframe retry across concurrent charts with the same filtered URL', async () => {
  vi.useFakeTimers()
  try {
    const bar = { timestamp: 0, open: 100, high: 105, low: 95, close: 100 }
    let fiveMinCalls = 0
    let weeklyCalls = 0
    const transport = vi.fn(async (url) => {
      if (url === `${HISTORY_URL}?tf=1m`) return Response.json({ success: true, candles: { '1m': [bar] } })
      if (url === `${HISTORY_URL}?tf=5m`) {
        fiveMinCalls += 1
        return Response.json({ success: true, candles: { '5m': fiveMinCalls === 1 ? [] : [bar] } })
      }
      if (url === `${HISTORY_URL}?tf=1w`) {
        weeklyCalls += 1
        return Response.json({ success: true, candles: { '1w': weeklyCalls === 1 ? [] : [bar] } })
      }
      throw new Error(`Unexpected URL: ${url}`)
    })
    mockApi([
      'GET /api/updown/candles?tf=1m',
      'GET /api/updown/candles?tf=5m',
      'GET /api/updown/candles?tf=1w',
    ], transport)

    const ready = renderHook(() => useCandleData('coinbase', { historyUrl: HISTORY_URL, defaultInterval: '1m' }))
    const missing = Array.from({ length: 10 }, (_, i) => renderHook(() =>
      useCandleData('coinbase', { historyUrl: HISTORY_URL, defaultInterval: i === 9 ? '1w' : '5m' })))
    await act(async () => {})
    // 1m, 9x 5m (coalesced into 1), and 1w -> 3 distinct filtered URLs
    expect(transport).toHaveBeenCalledTimes(3)
    expect(fiveMinCalls).toBe(1)
    expect(weeklyCalls).toBe(1)
    expect(ready.result.current.chartData).toHaveLength(1)
    expect(missing.every(hook => hook.result.current.isLoading)).toBe(true)

    missing[0].unmount()
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    // Remaining 8x 5m coalesce into 1 retry + 1w retry -> 5 total calls
    expect(transport).toHaveBeenCalledTimes(5)
    expect(fiveMinCalls).toBe(2)
    expect(weeklyCalls).toBe(2)
    expect(missing.slice(1).every(hook => hook.result.current.chartData.length === 1)).toBe(true)
  } finally {
    vi.useRealTimers()
  }
})

it('keeps idle chart data stable and flushes buffered ticks when the tab returns', async () => {
  vi.useFakeTimers()
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  try {
    mockApi(['GET /api/updown/candles?tf=1m'], makeFetchMock({ '1m': [
      { timestamp: 0, open: 100, high: 105, low: 95, close: 100 },
    ] }))
    const { result, rerender } = renderHook(({ tick }) => useCandleDataWithTicks('coinbase', tick, 1000, { defaultInterval: '1m' }), {
      initialProps: { tick: null },
    })
    await act(async () => {})
    const initial = result.current.chartData
    expect(initial).toHaveLength(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    expect(result.current.chartData).toBe(initial)

    visibility.mockReturnValue('hidden')
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    rerender({ tick: 120 })
    await act(async () => { await vi.advanceTimersByTimeAsync(10000) })
    expect(result.current.chartData).toBe(initial)

    visibility.mockReturnValue('visible')
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    expect(result.current.chartData[0].price).toBe(120)
  } finally {
    vi.useRealTimers()
  }
})

it.each(['coinbase', 'cryptocom'])('loads %s history, overlay and live ticks from the chart inputs', async (source) => {
  const fetchMock = vi.fn(async () => Response.json({
    success: true,
    source,
    candles: { '1m': [{ timestamp: 0, open: 200, high: 205, low: 195, close: 201, volume: 1 }] },
    overlay: { source: source === 'coinbase' ? 'cryptocom' : 'coinbase', closes: {
      '1m': [{ timestamp: 0, close: 101 }],
      '5m': [{ timestamp: 0, close: 99 }],
    } },
  }))
  mockApi(['GET /api/updown/candles?tf=1m'], fetchMock)
  const { result, rerender } = renderHook(
    tick => useCandleDataWithTicks('coinbase', tick?.price, tick?.timestamp, { defaultInterval: '1m', expectedSource: source }),
    { initialProps: null },
  )
  await vi.waitFor(() => expect(result.current.chartData.length).toBe(1))
  expect(result.current.chartData[0].price).toBe(201)
  expect(result.current.historySource).toBe(source)
  expect(result.current.overlayCloses).toEqual([{ timestamp: 0, close: 101 }])
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([`${HISTORY_URL}?tf=1m`])

  rerender({ price: 202, timestamp: 60_000 })
  expect(result.current.chartData.map(c => c.price)).toEqual([201, 202])
})

describe('history source check', () => {
  const answer = (source) => Response.json({
      success: true,
      source,
      candles: { '1m': [{ timestamp: 0, open: 200, high: 205, low: 195, close: source === 'cryptocom' ? 201 : 101, volume: 1 }] },
      overlay: { source: source === 'cryptocom' ? 'coinbase' : 'cryptocom', closes: { '1m': [] } },
    }, { headers: new Headers({ 'content-type': 'application/json' }) })

  it('refetches once when the history is on another venue than the chart expects', async () => {
    const sources = ['coinbase', 'cryptocom']
    const fetchMock = vi.fn(async () => answer(sources.shift()))
    mockApi(['GET /api/updown/candles?tf=1m'], fetchMock)
    const { result } = renderHook(() =>
      useCandleData('coinbase', { historyUrl: HISTORY_URL, defaultInterval: '1m', expectedSource: 'cryptocom' })
    )
    await vi.waitFor(() => expect(result.current.chartData.length).toBe(1))
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(result.current.chartData[0].price).toBe(201)
    expect(result.current.historySource).toBe('cryptocom')
    expect(result.current.error).toBeNull()
  })

  it('shows an error, and draws nothing, when the refetch is still on the other venue', async () => {
    const fetchMock = vi.fn(async () => answer('coinbase'))
    mockApi(['GET /api/updown/candles?tf=1m'], fetchMock)
    const { result } = renderHook(() =>
      useCandleData('coinbase', { historyUrl: HISTORY_URL, defaultInterval: '1m', expectedSource: 'cryptocom' })
    )
    await vi.waitFor(() => expect(result.current.isLoading).toBe(false))
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(result.current.error).toBe('Chart history is on coinbase, not cryptocom; reload the page')
    expect(result.current.chartData).toEqual([])
  })
})

describe('live observation eviction', () => {
  it('drops the oldest inserted keys first without sorting', () => {
    const map = new Map([[1000, 'a'], [2000, 'b'], [3000, 'c'], [4000, 'd']])
    const sortSpy = vi.spyOn(Array.prototype, 'sort')
    evictOldest(map, 2)
    expect(sortSpy).not.toHaveBeenCalled()
    expect([...map.keys()]).toEqual([3000, 4000])
    evictOldest(map, 5)
    expect(map.size).toBe(2)
  })

  it('computes optional indicator series only when requested', async () => {
    const candles = Array.from({ length: 120 }, (_, i) => ({ timestamp: i * 60_000, open: 100 + i, high: 102 + i, low: 99 + i, close: 101 + i, volume: 1 }))
    mockApi(['GET /api/updown/candles?tf=1m'], makeFetchMock({ '1m': candles }))
    const { result } = renderHook(() => useCandleData('coinbase', { historyUrl: HISTORY_URL, defaultInterval: '1m', maxBucketsOverride: 30, overlays: ['rsi', 'atomoku'] }))
    await vi.waitFor(() => expect(result.current.chartData.length).toBe(30))
    const latest = result.current.chartData.at(-1)
    expect(latest.rsi).not.toBeNull()
    expect(latest.atomokuConv).not.toBeNull()
    expect(latest.stochK).toBeNull()
    expect(latest.macdLine).toBeNull()
  })
})

describe('timeframe and overlay query filtering', () => {
  const bar = (timestamp, close, volume = 10) => ({ timestamp, open: close, high: close + 5, low: close - 5, close, volume })

  it('sends tf and overlay=false on mount, rollover, reconnect, and fetches overlay closes on toggle without clearing primary candles', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(605_000)
    try {
      const realtime = fakeRealtime({ shared: true })
      const requestedUrls = []
      const fetchMock = vi.fn(async (url) => {
        requestedUrls.push(url)
        const withOverlay = !url.includes('overlay=false')
        return Response.json({
          success: true,
          source: 'coinbase',
          candles: { '1m': [bar(540_000, 100, 10)] },
          overlay: {
            source: 'cryptocom',
            closes: withOverlay ? { '1m': [{ timestamp: 540_000, close: 101 }] } : {},
          },
        })
      })
      mockApi([
        'GET /api/updown/candles?tf=1m&overlay=false',
        'GET /api/updown/candles?tf=1m',
      ], fetchMock)

      const loadingStates = []
      const { result, rerender } = renderHook(
        ({ tick, includeOverlay }) => {
          const data = useCandleDataWithTicks('coinbase', tick?.price, tick?.timestamp, {
            defaultInterval: '1m',
            includeOverlay,
          })
          loadingStates.push(data.isLoading)
          return data
        },
        { initialProps: { tick: null, includeOverlay: false } },
      )
      await act(async () => {})

      expect(requestedUrls).toEqual(['/api/updown/candles?tf=1m&overlay=false'])
      expect(result.current.chartData.map(c => c.price)).toEqual([100])
      expect(result.current.overlayCloses).toEqual([])
      const settledLoadingIndex = loadingStates.length

      // 60-second rollover while overlay is hidden keeps overlay=false
      vi.setSystemTime(610_000)
      rerender({ tick: { price: 105, timestamp: 610_000 }, includeOverlay: false })
      vi.setSystemTime(661_000)
      rerender({ tick: { price: 110, timestamp: 661_000 }, includeOverlay: false })
      await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
      expect(requestedUrls).toEqual([
        '/api/updown/candles?tf=1m&overlay=false',
        '/api/updown/candles?tf=1m&overlay=false',
      ])

      // WebSocket reconnect while overlay is hidden keeps overlay=false
      await act(async () => { realtime.reconnect() })
      expect(requestedUrls.at(-1)).toBe('/api/updown/candles?tf=1m&overlay=false')

      // Enable overlay on already-mounted chart: fetches overlay closes without clearing primary candles or flashing loading
      const primaryPricesBefore = result.current.chartData.map(c => c.price)
      rerender({ tick: { price: 110, timestamp: 661_000 }, includeOverlay: true })
      await act(async () => {})
      expect(requestedUrls.at(-1)).toBe('/api/updown/candles?tf=1m')
      expect(result.current.overlayCloses).toEqual([{ timestamp: 540_000, close: 101 }])
      expect(result.current.chartData.map(c => c.price)).toEqual(primaryPricesBefore)
      expect(loadingStates.slice(settledLoadingIndex)).not.toContain(true)

      // Disabling overlay does not trigger an immediate fetch, and next reconnect omits overlay closes again
      const callsBeforeDisable = requestedUrls.length
      rerender({ tick: { price: 110, timestamp: 661_000 }, includeOverlay: false })
      await act(async () => {})
      expect(requestedUrls).toHaveLength(callsBeforeDisable)

      await act(async () => { realtime.reconnect() })
      expect(requestedUrls.at(-1)).toBe('/api/updown/candles?tf=1m&overlay=false')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('linear live pruning and aggregation parity', () => {
  const INTERVAL_CASES = [
    { interval: '1m', bucketMs: 60_000, baseTs: Date.UTC(2026, 0, 5, 0, 0, 0) },
    { interval: '1h', bucketMs: 3_600_000, baseTs: Date.UTC(2026, 0, 5, 0, 0, 0) },
    { interval: '1d', bucketMs: 86_400_000, baseTs: Date.UTC(2026, 0, 5, 0, 0, 0) },
    // 2026-01-05 is Monday 00:00 UTC
    { interval: '1w', bucketMs: 604_800_000, baseTs: Date.UTC(2026, 0, 5, 0, 0, 0) },
  ]

  it.each(INTERVAL_CASES)(
    'preserves exact OHLC, volume, and hasLiveTicks parity for $interval with mixed completed and open live observations',
    async ({ interval, bucketMs, baseTs }) => {
      const t0 = baseTs
      const t1 = baseTs + bucketMs
      const t2 = baseTs + 2 * bucketMs

      let fetchCount = 0
      mockApi([`GET /api/updown/candles?tf=${interval}`], async () => {
        fetchCount++
        if (fetchCount === 1) {
          return Response.json({
            success: true,
            candles: {
              [interval]: [
                { timestamp: t0, open: 100, high: 106, low: 94, close: 102, volume: 12 },
              ],
            },
          }, { headers: new Headers({ 'content-type': 'application/json' }) })
        }
        return Response.json({
          success: true,
          candles: {
            [interval]: [
              { timestamp: t0, open: 100, high: 106, low: 94, close: 102, volume: 12 },
              // Finalized candle for t1: higher close (119), wider low (98), historical open (103)
              { timestamp: t1, open: 103, high: 120, low: 98, close: 119, volume: 45 },
              // Stale snapshot for still-open candle t2
              { timestamp: t2, open: 119, high: 124, low: 115, close: 121, volume: 8 },
            ],
          },
        }, { headers: new Headers({ 'content-type': 'application/json' }) })
      })

      let props = {
        tickPrice: null,
        tickTimestamp: null,
        options: { defaultInterval: interval, maxBucketsOverride: 10 },
      }
      const { result, rerender } = renderHook(() =>
        useCandleDataWithTicks('coinbase', props.tickPrice, props.tickTimestamp, props.options)
      )

      await vi.waitFor(() => expect(result.current.chartData.length).toBe(1))

      // Live ticks in t1 (including near the end of the bucket — Sunday 23:59:59 UTC for 1w)
      props = { ...props, tickPrice: 110, tickTimestamp: t1 + 1_000 }; rerender()
      props = { ...props, tickPrice: 126, tickTimestamp: t1 + 2_000 }; rerender() // live high 126 > hist high 120
      props = { ...props, tickPrice: 114, tickTimestamp: t1 + bucketMs - 1_000 }; rerender()

      // Live ticks in open bucket t2, delivered out of timestamp order to verify minTs/maxTs tracking
      props = { ...props, tickPrice: 132, tickTimestamp: t2 + 3_000 }; rerender() // latest ts -> close 132
      props = { ...props, tickPrice: 112, tickTimestamp: t2 + 1_000 }; rerender() // earliest ts -> open 112, low 112
      props = { ...props, tickPrice: 140, tickTimestamp: t2 + 2_000 }; rerender() // middle ts -> high 140

      // Trigger authoritative history refresh after t1 has completed while t2 remains open
      props = { ...props, tickPrice: null, tickTimestamp: null }; rerender()
      act(() => {
        result.current.retry()
      })
      await vi.waitFor(() => {
        expect(fetchCount).toBe(2)
        expect(result.current.isLoading).toBe(false)
      })

      // Re-project via maxBucketsOverride change to prove completed t1 live observations were pruned
      props = { ...props, options: { ...props.options, maxBucketsOverride: 20 } }; rerender()

      const b0 = result.current.chartData.find(c => c.time === t0)
      const b1 = result.current.chartData.find(c => c.time === t1)
      const b2 = result.current.chartData.find(c => c.time === t2)

      expect(b0).toMatchObject({
        open: 100, high: 106, low: 94, price: 102, volume: 12, hasLiveTicks: false,
      })
      expect(b1).toMatchObject({
        open: 103, high: 126, low: 98, price: 119, volume: 45, hasLiveTicks: false,
      })
      expect(b2).toMatchObject({
        open: 119, high: 140, low: 112, price: 132, volume: 8, hasLiveTicks: true,
      })
    }
  )

  it('prunes completed live observations in O(C + L) without sorting live observations', async () => {
    const bucketMs = 3_600_000 // 1h
    const completedCount = 100
    const baseTs = Date.UTC(2026, 0, 1, 0, 0, 0)
    const openBucketTs = baseTs + completedCount * bucketMs

    const historicalBatch = Array.from({ length: completedCount }, (_, i) => ({
      timestamp: baseTs + i * bucketMs,
      open: 100 + i,
      high: 105 + i,
      low: 95 + i,
      close: 102 + i,
      volume: 10 + i,
    }))

    let fetchCount = 0
    mockApi(['GET /api/updown/candles?tf=1h'], async () => {
      fetchCount++
      if (fetchCount === 1) {
        return Response.json({
          success: true,
          candles: { '1h': historicalBatch },
        }, { headers: new Headers({ 'content-type': 'application/json' }) })
      }
      // Refresh returns all 100 completed candles with updated close (+0.5)
      return Response.json({
        success: true,
        candles: {
          '1h': historicalBatch.map(c => ({ ...c, close: c.close + 0.5 })),
        },
      }, { headers: new Headers({ 'content-type': 'application/json' }) })
    })

    const onTickRef = { current: null }
    const { result } = renderHook(() => {
      const subscribeTicks = useCallback(listener => {
        onTickRef.current = listener
        return () => { onTickRef.current = null }
      }, [])
      return useCandleData('coinbase', {
        historyUrl: HISTORY_URL,
        defaultInterval: '1h',
        maxBucketsOverride: 150,
        subscribeTicks,
      })
    })

    await vi.waitFor(() => expect(result.current.chartData.length).toBe(completedCount))

    // Seed 1,000 fine-grained (1s) live observations:
    // 500 spread across the last completed bucket + 500 in the current open bucket.
    const liveCount = 1000
    const lastCompletedTs = baseTs + (completedCount - 1) * bucketMs
    act(() => {
      for (let i = 0; i < 500; i++) {
        onTickRef.current({ price: 200 + (i % 10), timestamp: lastCompletedTs + i * 1_000 })
      }
      for (let i = 0; i < 500; i++) {
        onTickRef.current({ price: 300 + (i % 15), timestamp: openBucketTs + i * 1_000 })
      }
    })

    // Instrument Map.prototype.keys and Array.prototype.sort during the history refresh
    let largeMapKeyReads = 0
    let maxSortedArrayLength = 0
    const origKeys = Map.prototype.keys
    const origSort = Array.prototype.sort

    const keysSpy = vi.spyOn(Map.prototype, 'keys').mockImplementation(function () {
      if (this.size >= 500) {
        const iter = origKeys.call(this)
        return {
          [Symbol.iterator]() { return this },
          next() {
            const res = iter.next()
            if (!res.done) largeMapKeyReads++
            return res
          },
        }
      }
      return origKeys.call(this)
    })
    const sortSpy = vi.spyOn(Array.prototype, 'sort').mockImplementation(function (...args) {
      if (this.length > maxSortedArrayLength) maxSortedArrayLength = this.length
      return origSort.apply(this, args)
    })

    try {
      act(() => {
        result.current.retry()
      })
      await vi.waitFor(() => {
        expect(fetchCount).toBe(2)
        expect(result.current.isLoading).toBe(false)
      })
    } finally {
      keysSpy.mockRestore()
      sortSpy.mockRestore()
    }

    // O(C + L) pruning scans liveObservationsMapRef at most once (<= liveCount key reads).
    // An O(C x L) nested loop would read ~50,000+ keys across 100 completed candles.
    expect(largeMapKeyReads).toBe(liveCount)
    // Live observations (1,000 entries -> 500 remaining) must never be sorted.
    expect(maxSortedArrayLength).toBeLessThan(200)

    const lastCompleted = result.current.chartData.find(c => c.time === lastCompletedTs)
    const openBucket = result.current.chartData.find(c => c.time === openBucketTs)
    expect(lastCompleted.hasLiveTicks).toBe(false)
    expect(lastCompleted.price).toBe(102 + (completedCount - 1) + 0.5)
    expect(openBucket.hasLiveTicks).toBe(true)
    expect(openBucket.high).toBe(314)
    expect(openBucket.low).toBe(300)
    expect(openBucket.price).toBe(300 + (499 % 15))
  })
})
