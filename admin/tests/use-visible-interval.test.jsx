import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'
import { useVisibleInterval } from '../src/hooks/useVisibleInterval'

function setVisibility(state, dispatch = true) {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
  if (dispatch) document.dispatchEvent(new Event('visibilitychange'))
}

describe('useVisibleInterval', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    setVisibility('visible', false)
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.restoreAllMocks()
    delete document.visibilityState
  })

  it('runs immediately on visible mount and ticks on interval', () => {
    const callback = vi.fn()
    renderHook(() => useVisibleInterval(callback, 1000))

    expect(callback).toHaveBeenCalledTimes(1)

    act(() => { vi.advanceTimersByTime(1000) })
    expect(callback).toHaveBeenCalledTimes(2)

    act(() => { vi.advanceTimersByTime(2500) })
    expect(callback).toHaveBeenCalledTimes(4)
  })

  it('does not run or start interval when mounted hidden, then runs on visibility return', () => {
    setVisibility('hidden', false)
    const callback = vi.fn()
    renderHook(() => useVisibleInterval(callback, 1000))

    expect(callback).not.toHaveBeenCalled()
    act(() => { vi.advanceTimersByTime(5000) })
    expect(callback).not.toHaveBeenCalled()

    act(() => { setVisibility('visible') })
    expect(callback).toHaveBeenCalledTimes(1)

    act(() => { vi.advanceTimersByTime(2000) })
    expect(callback).toHaveBeenCalledTimes(3)
  })

  it('pauses ticks while hidden and runs immediately on return before resuming ticks', () => {
    const callback = vi.fn()
    renderHook(() => useVisibleInterval(callback, 1000))

    expect(callback).toHaveBeenCalledTimes(1)
    act(() => { vi.advanceTimersByTime(1000) })
    expect(callback).toHaveBeenCalledTimes(2)

    act(() => { setVisibility('hidden') })
    act(() => { vi.advanceTimersByTime(5000) })
    expect(callback).toHaveBeenCalledTimes(2)

    act(() => { setVisibility('visible') })
    expect(callback).toHaveBeenCalledTimes(3)

    act(() => { vi.advanceTimersByTime(1000) })
    expect(callback).toHaveBeenCalledTimes(4)
  })

  it('uses the latest callback ref without resetting the active interval', () => {
    const calls = []
    const { rerender } = renderHook(
      ({ label }) => useVisibleInterval(() => calls.push(label), 1000),
      { initialProps: { label: 'v1' } },
    )

    expect(calls).toEqual(['v1'])

    // Advance partway through the interval, then rerender with a new inline callback
    act(() => { vi.advanceTimersByTime(600) })
    rerender({ label: 'v2' })
    expect(calls).toEqual(['v1'])

    // Only 400ms remains on the existing interval — if it were reset, this would not fire
    act(() => { vi.advanceTimersByTime(400) })
    expect(calls).toEqual(['v1', 'v2'])

    // Returning from hidden also invokes the latest callback
    act(() => { setVisibility('hidden') })
    rerender({ label: 'v3' })
    act(() => { setVisibility('visible') })
    expect(calls).toEqual(['v1', 'v2', 'v3'])
  })

  it('restarts the interval when intervalMs changes', () => {
    const callback = vi.fn()
    const { rerender } = renderHook(
      ({ intervalMs }) => useVisibleInterval(callback, intervalMs),
      { initialProps: { intervalMs: 1000 } },
    )

    expect(callback).toHaveBeenCalledTimes(1)
    rerender({ intervalMs: 500 })
    expect(callback).toHaveBeenCalledTimes(2)

    act(() => { vi.advanceTimersByTime(1000) })
    expect(callback).toHaveBeenCalledTimes(4)
  })

  it('clears the active interval and removes the visibilitychange listener on unmount', () => {
    const removeSpy = vi.spyOn(document, 'removeEventListener')
    const callback = vi.fn()
    const { unmount } = renderHook(() => useVisibleInterval(callback, 1000))

    expect(callback).toHaveBeenCalledTimes(1)
    unmount()

    expect(removeSpy).toHaveBeenCalledWith('visibilitychange', expect.any(Function))
    act(() => { vi.advanceTimersByTime(5000) })
    act(() => { setVisibility('hidden') })
    act(() => { setVisibility('visible') })
    expect(callback).toHaveBeenCalledTimes(1)
  })
})
