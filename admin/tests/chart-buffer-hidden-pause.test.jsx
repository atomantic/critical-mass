import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook, cleanup } from '@testing-library/react'
import { useChartDataBuffer } from '../src/hooks/useChartDataBuffer'

function setVisibility(state) {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
  document.dispatchEvent(new Event('visibilitychange'))
}

const statusAt = price => ({ market: { lastPrice: price, atr1m: 1, atr5m: 2 }, regime: { mode: 'NORMAL' } })

describe('useChartDataBuffer hidden-tab pause', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    setVisibility('visible')
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    delete document.visibilityState
  })

  it('does not flush or re-render while the tab is hidden, then flushes on return', () => {
    let renders = 0
    const { result, rerender } = renderHook(({ status }) => {
      renders++
      return useChartDataBuffer(status)
    }, { initialProps: { status: statusAt(100) } })

    act(() => { vi.advanceTimersByTime(5000) })

    setVisibility('hidden')
    rerender({ status: statusAt(101) })
    const hiddenBaseline = renders
    act(() => { vi.advanceTimersByTime(20000) })
    expect(renders).toBe(hiddenBaseline)

    const before = result.current.priceHistory.length
    act(() => { setVisibility('visible') })
    expect(renders).toBeGreaterThan(hiddenBaseline)
    expect(result.current.priceHistory.length).toBeGreaterThan(before)
  })
})
