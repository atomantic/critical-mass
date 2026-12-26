import React from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { renderHook, render, act } from '@testing-library/react'
import {
  useChartDataBuffer,
  mergeTimeSeries,
  mergeRegimeHistory,
  MAX_RETENTION_MS,
} from '../src/hooks/useChartDataBuffer'

describe('mergeTimeSeries', () => {
  const now = 1700000000000
  const cutoff = now - MAX_RETENTION_MS

  it('merges cache with live refs in timestamp order', () => {
    const cached = [
      { timestamp: now - 5000, price: 100 },
      { timestamp: now - 3000, price: 105 },
    ]
    const live = [
      { timestamp: now - 2000, price: 110 },
      { timestamp: now - 1000, price: 115 },
    ]
    const result = mergeTimeSeries(cached, live, cutoff)
    expect(result).toEqual([
      { timestamp: now - 5000, price: 100 },
      { timestamp: now - 3000, price: 105 },
      { timestamp: now - 2000, price: 110 },
      { timestamp: now - 1000, price: 115 },
    ])
  })

  it('gives live data winning priority on equal timestamps', () => {
    const cached = [
      { timestamp: now - 2000, price: 100, source: 'cache' },
      { timestamp: now - 1000, price: 105, source: 'cache' },
    ]
    const live = [
      { timestamp: now - 1000, price: 120, source: 'live' },
    ]
    const result = mergeTimeSeries(cached, live, cutoff)
    expect(result).toHaveLength(2)
    expect(result[0]).toEqual({ timestamp: now - 2000, price: 100, source: 'cache' })
    expect(result[1]).toEqual({ timestamp: now - 1000, price: 120, source: 'live' })
  })

  it('filters out samples older than the cutoff', () => {
    const cached = [
      { timestamp: cutoff - 1000, price: 90 }, // expired
      { timestamp: cutoff + 1000, price: 95 }, // valid
    ]
    const live = [
      { timestamp: cutoff - 500, price: 92 }, // expired
      { timestamp: now - 500, price: 110 }, // valid
    ]
    const result = mergeTimeSeries(cached, live, cutoff)
    expect(result).toEqual([
      { timestamp: cutoff + 1000, price: 95 },
      { timestamp: now - 500, price: 110 },
    ])
  })

  it('does not discard live data when cache array is empty or undefined', () => {
    const live = [
      { timestamp: now - 2000, price: 100 },
      { timestamp: now - 1000, price: 105 },
    ]
    expect(mergeTimeSeries([], live, cutoff)).toEqual(live)
    expect(mergeTimeSeries(null, live, cutoff)).toEqual(live)
    expect(mergeTimeSeries(undefined, live, cutoff)).toEqual(live)
  })

  it('bounds output length to maxPoints, keeping the most recent', () => {
    const cached = Array.from({ length: 50 }, (_, i) => ({ timestamp: now - 50000 + i * 1000, price: i }))
    const result = mergeTimeSeries(cached, [], cutoff, 10)
    expect(result).toHaveLength(10)
    expect(result[0].price).toBe(40)
    expect(result[9].price).toBe(49)
  })
})

describe('mergeRegimeHistory', () => {
  const now = 1700000000000
  const cutoff = now - MAX_RETENTION_MS

  it('merges transitions in timestamp order and avoids duplicate adjacent modes', () => {
    const cached = [
      { timestamp: now - 5000, mode: 'HARVEST' },
      { timestamp: now - 3000, mode: 'TREND' },
    ]
    const live = [
      { timestamp: now - 2000, mode: 'TREND' }, // duplicate adjacent mode
      { timestamp: now - 1000, mode: 'CAUTION' },
    ]
    const result = mergeRegimeHistory(cached, live, cutoff)
    expect(result).toEqual([
      { timestamp: now - 5000, mode: 'HARVEST' },
      { timestamp: now - 3000, mode: 'TREND' },
      { timestamp: now - 1000, mode: 'CAUTION' },
    ])
  })

  it('preserves earlier boundary change when live has an earlier transition than cache duplicate', () => {
    const cached = [
      { timestamp: now - 5000, mode: 'HARVEST' },
      { timestamp: now - 2000, mode: 'TREND' },
    ]
    const live = [
      { timestamp: now - 3000, mode: 'TREND' }, // earlier transition to TREND
    ]
    const result = mergeRegimeHistory(cached, live, cutoff)
    expect(result).toEqual([
      { timestamp: now - 5000, mode: 'HARVEST' },
      { timestamp: now - 3000, mode: 'TREND' },
    ])
  })

  it('gives live data winning priority on equal timestamps', () => {
    const cached = [
      { timestamp: now - 2000, mode: 'HARVEST', source: 'cache' },
      { timestamp: now - 1000, mode: 'TREND', source: 'cache' },
    ]
    const live = [
      { timestamp: now - 1000, mode: 'CAUTION', source: 'live' },
    ]
    const result = mergeRegimeHistory(cached, live, cutoff)
    expect(result).toEqual([
      { timestamp: now - 2000, mode: 'HARVEST', source: 'cache' },
      { timestamp: now - 1000, mode: 'CAUTION', source: 'live' },
    ])
  })

  it('does not discard live regime transitions when cache is empty', () => {
    const live = [
      { timestamp: now - 2000, mode: 'HARVEST' },
      { timestamp: now - 1000, mode: 'TREND' },
    ]
    expect(mergeRegimeHistory([], live, cutoff)).toEqual(live)
    expect(mergeRegimeHistory(null, live, cutoff)).toEqual(live)
  })

  it('filters out regime transitions older than cutoff', () => {
    const cached = [
      { timestamp: cutoff - 5000, mode: 'HARVEST' },
      { timestamp: cutoff + 1000, mode: 'CAUTION' },
    ]
    const result = mergeRegimeHistory(cached, [], cutoff)
    expect(result).toEqual([
      { timestamp: cutoff + 1000, mode: 'CAUTION' },
    ])
  })

  it('ignores entries missing mode and prevents invalid live entries from overwriting valid cached transitions', () => {
    const cached = [
      { timestamp: now - 3000, mode: 'HARVEST' },
      { timestamp: now - 2000, mode: 'TREND' },
      { timestamp: now - 1500, mode: '' },
      { timestamp: now - 1200 },
    ]
    const live = [
      { timestamp: now - 2000, mode: '' },
      { timestamp: now - 2000, mode: null },
      { timestamp: now - 1000, mode: 'CAUTION' },
    ]
    const result = mergeRegimeHistory(cached, live, cutoff)
    expect(result).toEqual([
      { timestamp: now - 3000, mode: 'HARVEST' },
      { timestamp: now - 2000, mode: 'TREND' },
      { timestamp: now - 1000, mode: 'CAUTION' },
    ])
  })

  it('applies maxPoints capping after adjacent-mode deduplication', () => {
    const cached = [
      { timestamp: now - 7000, mode: 'HARVEST' },
      { timestamp: now - 6000, mode: 'HARVEST' },
      { timestamp: now - 5000, mode: 'TREND' },
      { timestamp: now - 4000, mode: 'TREND' },
    ]
    const live = [
      { timestamp: now - 3000, mode: 'CAUTION' },
      { timestamp: now - 2000, mode: 'CAUTION' },
      { timestamp: now - 1000, mode: 'HARVEST' },
    ]

    expect(mergeRegimeHistory(cached, live, cutoff, 4)).toEqual([
      { timestamp: now - 7000, mode: 'HARVEST' },
      { timestamp: now - 5000, mode: 'TREND' },
      { timestamp: now - 3000, mode: 'CAUTION' },
      { timestamp: now - 1000, mode: 'HARVEST' },
    ])

    expect(mergeRegimeHistory(cached, live, cutoff, 2)).toEqual([
      { timestamp: now - 3000, mode: 'CAUTION' },
      { timestamp: now - 1000, mode: 'HARVEST' },
    ])
  })

  it('filters out entries with malformed timestamps while accepting valid numeric strings', () => {
    const cached = [
      null,
      undefined,
      { timestamp: null, mode: 'HARVEST' },
      { timestamp: undefined, mode: 'HARVEST' },
      { timestamp: Number.NaN, mode: 'HARVEST' },
      { timestamp: Number.POSITIVE_INFINITY, mode: 'HARVEST' },
      { timestamp: '', mode: 'HARVEST' },
      { timestamp: '   ', mode: 'HARVEST' },
      { timestamp: 'not-a-timestamp', mode: 'HARVEST' },
      { timestamp: String(now - 2000), mode: 'HARVEST' },
    ]
    const live = [
      { timestamp: {}, mode: 'TREND' },
      { timestamp: now - 1000, mode: 'CAUTION' },
    ]
    const result = mergeRegimeHistory(cached, live, cutoff)
    expect(result).toEqual([
      { timestamp: String(now - 2000), mode: 'HARVEST' },
      { timestamp: now - 1000, mode: 'CAUTION' },
    ])
  })
})

describe('useChartDataBuffer hook', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('retains live samples accumulated before delayed cache load', () => {
    const startTime = 1700000000000
    vi.setSystemTime(startTime)

    let currentStatus = {
      market: { lastPrice: 120, atr1m: 10, atr5m: 12, realizedVol: 0.8, volBaseline: 0.5 },
      regime: { mode: 'TREND', since: startTime },
    }

    const { result, rerender } = renderHook(({ status }) => useChartDataBuffer(status), {
      initialProps: { status: currentStatus },
    })

    // Advance 1.5s so lastSampleTime advances and push another tick
    vi.advanceTimersByTime(1500)
    currentStatus = {
      market: { lastPrice: 125, atr1m: 11, atr5m: 13, realizedVol: 0.9, volBaseline: 0.5 },
      regime: { mode: 'TREND', since: startTime },
    }
    rerender({ status: currentStatus })

    // Now delayed cache arrives with older timestamp data
    const cachedData = {
      priceHistory: [
        { timestamp: startTime - 10000, price: 100, atr1m: 8, atr5m: 9 },
        { timestamp: startTime - 5000, price: 105, atr1m: 9, atr5m: 10 },
      ],
      atrHistory: [
        { timestamp: startTime - 10000, atr1m: 8, atr5m: 9, realizedVol: 0.6, volBaseline: 0.5 },
        { timestamp: startTime - 5000, atr1m: 9, atr5m: 10, realizedVol: 0.7, volBaseline: 0.5 },
      ],
      regimeHistory: [
        { timestamp: startTime - 10000, mode: 'HARVEST', since: startTime - 10000 },
      ],
    }

    act(() => {
      result.current.initializeFromCache(cachedData)
    })

    // Assert that priceHistory has both older cached points AND newer live points
    expect(result.current.priceHistory).toHaveLength(4)
    expect(result.current.priceHistory[0].price).toBe(100)
    expect(result.current.priceHistory[1].price).toBe(105)
    expect(result.current.priceHistory[2].price).toBe(120)
    expect(result.current.priceHistory[3].price).toBe(125)

    // Assert that regimeHistory has both HARVEST (from cache) and TREND (from live)
    expect(result.current.regimeHistory).toHaveLength(2)
    expect(result.current.regimeHistory[0].mode).toBe('HARVEST')
    expect(result.current.regimeHistory[1].mode).toBe('TREND')
  })

  it('has deterministic live-wins behavior on equal timestamps', () => {
    const startTime = 1700000000000
    vi.setSystemTime(startTime)

    const status = {
      market: { lastPrice: 120, atr1m: 10, atr5m: 12, realizedVol: 0.8, volBaseline: 0.5 },
      regime: { mode: 'TREND', since: startTime },
    }

    const { result } = renderHook(() => useChartDataBuffer(status))

    const cachedData = {
      priceHistory: [
        { timestamp: startTime, price: 100 }, // same timestamp as live!
      ],
      atrHistory: [
        { timestamp: startTime, atr1m: 5, atr5m: 6 },
      ],
      regimeHistory: [
        { timestamp: startTime, mode: 'HARVEST' },
      ],
    }

    act(() => {
      result.current.initializeFromCache(cachedData)
    })

    // Live data must win
    expect(result.current.priceHistory).toHaveLength(1)
    expect(result.current.priceHistory[0].price).toBe(120)
    expect(result.current.atrHistory[0].atr1m).toBe(10)
    expect(result.current.regimeHistory[0].mode).toBe('TREND')
  })

  it('does not discard live data when cache arrays are empty', () => {
    const startTime = 1700000000000
    vi.setSystemTime(startTime)

    const status = {
      market: { lastPrice: 120, atr1m: 10, atr5m: 12, realizedVol: 0.8, volBaseline: 0.5 },
      regime: { mode: 'TREND', since: startTime },
    }

    const { result } = renderHook(() => useChartDataBuffer(status))

    act(() => {
      result.current.initializeFromCache({
        priceHistory: [],
        atrHistory: [],
        regimeHistory: [],
      })
    })

    expect(result.current.priceHistory).toHaveLength(1)
    expect(result.current.priceHistory[0].price).toBe(120)
    expect(result.current.regimeHistory).toHaveLength(1)
    expect(result.current.regimeHistory[0].mode).toBe('TREND')
  })

  it.each([
    ['a refusal', { success: false, code: 'engine-busy' }],
    ['missing ATR history', { priceHistory: [], regimeHistory: [] }],
    ['non-array regime history', { priceHistory: [], atrHistory: [], regimeHistory: {} }],
  ])('accepts valid cache data after receiving %s', (_label, malformed) => {
    const startTime = 1700000000000
    vi.setSystemTime(startTime)
    const { result } = renderHook(() => useChartDataBuffer(null))

    act(() => {
      result.current.initializeFromCache(malformed)
    })
    expect(result.current.initialized).toBe(false)

    const priceHistory = [{ timestamp: startTime - 1000, price: 100 }]
    act(() => {
      result.current.initializeFromCache({ priceHistory, atrHistory: [], regimeHistory: [] })
    })
    expect(result.current.initialized).toBe(true)
    expect(result.current.priceHistory).toEqual(priceHistory)
  })

  it('initializes only once with stable callback identity', () => {
    const startTime = 1700000000000
    vi.setSystemTime(startTime)

    const { result, rerender } = renderHook(() => useChartDataBuffer(null))
    const firstCallback = result.current.initializeFromCache

    act(() => {
      result.current.initializeFromCache({
        priceHistory: [{ timestamp: startTime - 1000, price: 100 }],
        atrHistory: [],
        regimeHistory: [],
      })
    })

    expect(result.current.initialized).toBe(true)
    expect(result.current.priceHistory).toHaveLength(1)

    // Second call should be ignored
    act(() => {
      result.current.initializeFromCache({
        priceHistory: [{ timestamp: startTime - 500, price: 999 }],
        atrHistory: [],
        regimeHistory: [],
      })
    })
    expect(result.current.priceHistory[0].price).toBe(100)

    // Re-render and check callback identity
    rerender()
    expect(result.current.initializeFromCache).toBe(firstCallback)
  })

  it('clears all data and resets initialized state on clearData', () => {
    const startTime = 1700000000000
    vi.setSystemTime(startTime)

    const { result } = renderHook(() => useChartDataBuffer(null))

    act(() => {
      result.current.initializeFromCache({
        priceHistory: [{ timestamp: startTime - 1000, price: 100 }],
        atrHistory: [{ timestamp: startTime - 1000, atr1m: 5 }],
        regimeHistory: [{ timestamp: startTime - 1000, mode: 'HARVEST' }],
      })
    })
    expect(result.current.initialized).toBe(true)

    act(() => {
      result.current.clearData()
    })
    expect(result.current.initialized).toBe(false)
    expect(result.current.priceHistory).toEqual([])
    expect(result.current.atrHistory).toEqual([])
    expect(result.current.regimeHistory).toEqual([])
  })

  it('preserves atrHistory and regimeHistory references on price-only flushes', () => {
    const startTime = 1700000000000
    vi.setSystemTime(startTime)

    const { result, rerender } = renderHook(({ status }) => useChartDataBuffer(status), {
      initialProps: {
        status: {
          market: { lastPrice: 100, atr1m: 1, atr5m: 2, realizedVol: 0.5, volBaseline: 0.4 },
          regime: { mode: 'HARVEST', since: startTime },
        },
      },
    })

    // Initial mount flushes all three series
    const initialPriceRef = result.current.priceHistory
    const initialAtrRef = result.current.atrHistory
    const initialRegimeRef = result.current.regimeHistory
    expect(initialPriceRef).toHaveLength(1)
    expect(initialAtrRef).toHaveLength(1)
    expect(initialRegimeRef).toHaveLength(1)

    // Price-only tick (no ATR fields, same regime)
    vi.advanceTimersByTime(1500)
    rerender({
      status: {
        market: { lastPrice: 101 },
        regime: { mode: 'HARVEST', since: startTime },
      },
    })

    act(() => {
      vi.advanceTimersByTime(5000)
    })

    expect(result.current.priceHistory).not.toBe(initialPriceRef)
    expect(result.current.priceHistory).toHaveLength(2)
    expect(result.current.atrHistory).toBe(initialAtrRef)
    expect(result.current.regimeHistory).toBe(initialRegimeRef)
  })

  it('preserves regimeHistory reference across repeated price+ATR flushes until regime changes or expires', () => {
    const startTime = 1700000000000
    vi.setSystemTime(startTime)

    const { result, rerender } = renderHook(({ status }) => useChartDataBuffer(status), {
      initialProps: {
        status: {
          market: { lastPrice: 100, atr1m: 1, atr5m: 2 },
          regime: { mode: 'HARVEST', since: startTime },
        },
      },
    })

    const initialRegimeRef = result.current.regimeHistory
    expect(initialRegimeRef).toHaveLength(1)

    // Multiple 5-second flushes with price + ATR changes and unchanged regime
    for (let i = 1; i <= 3; i += 1) {
      vi.advanceTimersByTime(1500)
      rerender({
        status: {
          market: { lastPrice: 100 + i, atr1m: 1 + i * 0.1, atr5m: 2 },
          regime: { mode: 'HARVEST', since: startTime },
        },
      })
      act(() => {
        vi.advanceTimersByTime(5000)
      })
      expect(result.current.regimeHistory).toBe(initialRegimeRef)
    }

    // Advance past MAX_RETENTION_MS so the initial regime entry expires and must flush
    act(() => {
      vi.advanceTimersByTime(MAX_RETENTION_MS + 5000)
    })
    expect(result.current.regimeHistory).not.toBe(initialRegimeRef)
    expect(result.current.regimeHistory).toHaveLength(0)
  })

  it('triggers zero memoized RegimeTimeline and VolatilityChart re-renders across price-only flushes', () => {
    const startTime = 1700000000000
    vi.setSystemTime(startTime)

    let timelineRenders = 0
    let volatilityRenders = 0
    const MemoTimeline = React.memo(function MemoTimeline({ data }) {
      timelineRenders += 1
      return <span>{data.length}</span>
    })
    const MemoVolatility = React.memo(function MemoVolatility({ atrData, regimeData }) {
      volatilityRenders += 1
      return <span>{atrData.length}:{regimeData.length}</span>
    })

    function Harness({ status }) {
      const { atrHistory, regimeHistory } = useChartDataBuffer(status)
      return (
        <>
          <MemoTimeline data={regimeHistory} />
          <MemoVolatility atrData={atrHistory} regimeData={regimeHistory} />
        </>
      )
    }

    const { rerender } = render(
      <Harness
        status={{
          market: { lastPrice: 100, atr1m: 1, atr5m: 2 },
          regime: { mode: 'HARVEST', since: startTime },
        }}
      />,
    )

    const timelineBaseline = timelineRenders
    const volatilityBaseline = volatilityRenders

    // Five 5-second flushes with price-only ticks (no ATR, no regime transition)
    for (let i = 1; i <= 5; i += 1) {
      vi.advanceTimersByTime(1500)
      rerender(
        <Harness
          status={{
            market: { lastPrice: 100 + i },
            regime: { mode: 'HARVEST', since: startTime },
          }}
        />,
      )
      act(() => {
        vi.advanceTimersByTime(5000)
      })
    }

    expect(timelineRenders).toBe(timelineBaseline)
    expect(volatilityRenders).toBe(volatilityBaseline)
  })
})
