import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'

import { useLogStream } from '../src/hooks/useLogStream'
import { fakeRealtime } from './fixtures/fakeRealtime'

let socket
const fire = (event, data) => socket.emit(event, data)

// Lines are batched and flushed on a 100ms timer, so the helper advances
// fake timers past one flush window after each line.
function line(lineText) {
  act(() => {
    fire('logs:line', { processName: 'gateway', line: lineText, type: 'out', timestamp: 1 })
    vi.advanceTimersByTime(100)
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  socket = fakeRealtime({ shared: true, startConnected: true })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('useLogStream line batching', () => {
  it('coalesces a burst into one flush, caps at 2000 lines, and gives each line a unique id', () => {
    const { result } = renderHook(() => useLogStream('gateway', { lines: 10 }))
    act(() => {
      for (let i = 0; i < 2050; i += 1) fire('logs:line', { processName: 'gateway', line: `line ${i}`, type: 'out', timestamp: i })
    })
    expect(result.current.logs).toEqual([])
    act(() => vi.advanceTimersByTime(100))
    expect(result.current.logs).toHaveLength(2000)
    expect(result.current.logs[0].line).toBe('line 50')
    expect(result.current.logs.at(-1).line).toBe('line 2049')
    expect(new Set(result.current.logs.map((entry) => entry.id)).size).toBe(2000)
  })

  it('drops lines still waiting for a flush when cleared', () => {
    const { result } = renderHook(() => useLogStream('gateway', { lines: 10 }))
    act(() => fire('logs:line', { processName: 'gateway', line: 'pending', type: 'out', timestamp: 1 }))
    act(() => result.current.clear())
    act(() => vi.advanceTimersByTime(100))
    expect(result.current.logs).toEqual([])
  })
})

describe('useLogStream subscription buffer', () => {
  it('resets replayed lines on tail change, reconnect, and retry', () => {
    const { result, rerender } = renderHook(({ lines }) => useLogStream('gateway', { lines }), { initialProps: { lines: 10 } })
    line('first subscription')
    expect(result.current.logs.map((entry) => entry.line)).toEqual(['first subscription'])

    rerender({ lines: 20 })
    expect(result.current.logs).toEqual([])
    line('tail replay')
    expect(result.current.logs.map((entry) => entry.line)).toEqual(['tail replay'])

    act(() => socket.reconnect())
    expect(result.current.logs).toEqual([])
    line('reconnect replay')
    expect(result.current.logs.map((entry) => entry.line)).toEqual(['reconnect replay'])

    act(() => fire('logs:terminal', { processName: 'gateway', reason: 'exited' }))
    act(() => result.current.retry())
    expect(result.current.logs).toEqual([])
    line('retry replay')
    expect(result.current.logs.map((entry) => entry.line)).toEqual(['retry replay'])

    act(() => result.current.clear())
    expect(result.current.logs).toEqual([])
  })
})

describe('useLogStream logs:batch events', () => {
  it('ingests logs:batch events in order, caps at 2000 lines, and gives each line a unique id', () => {
    const { result } = renderHook(() => useLogStream('gateway', { lines: 2000 }))
    act(() => {
      for (let b = 0; b < 5; b += 1) {
        const lines = Array.from({ length: 410 }, (_, j) => `batch-${b}-line-${j}`)
        fire('logs:batch', { processName: 'gateway', type: 'stdout', timestamp: 100 + b, lines })
      }
    })
    expect(result.current.logs).toEqual([])
    act(() => vi.advanceTimersByTime(100))
    expect(result.current.logs).toHaveLength(2000)
    expect(result.current.logs[0].line).toBe('batch-0-line-50')
    expect(result.current.logs[0].type).toBe('stdout')
    expect(result.current.logs[0].timestamp).toBe(100)
    expect(result.current.logs.at(-1).line).toBe('batch-4-line-409')
    expect(result.current.logs.at(-1).timestamp).toBe(104)
    expect(new Set(result.current.logs.map((entry) => entry.id)).size).toBe(2000)
  })

  it('ignores logs:batch for other processes or empty line arrays', () => {
    const { result } = renderHook(() => useLogStream('gateway', { lines: 100 }))
    act(() => {
      fire('logs:batch', { processName: 'other', type: 'stdout', timestamp: 1, lines: ['wrong process'] })
      fire('logs:batch', { processName: 'gateway', type: 'stdout', timestamp: 2, lines: [] })
    })
    act(() => vi.advanceTimersByTime(100))
    expect(result.current.logs).toEqual([])
  })

  it('drops pending logs:batch entries on clear(), reconnect, and process switch', () => {
    const { result, rerender } = renderHook(
      ({ processName }) => useLogStream(processName, { lines: 100 }),
      { initialProps: { processName: 'gateway' } },
    )

    // clear()
    act(() => fire('logs:batch', { processName: 'gateway', type: 'stdout', timestamp: 1, lines: ['a', 'b'] }))
    act(() => result.current.clear())
    act(() => vi.advanceTimersByTime(100))
    expect(result.current.logs).toEqual([])

    // reconnect
    act(() => fire('logs:batch', { processName: 'gateway', type: 'stdout', timestamp: 2, lines: ['before-reconnect'] }))
    act(() => socket.reconnect())
    act(() => vi.advanceTimersByTime(100))
    expect(result.current.logs).toEqual([])

    // process switch
    act(() => fire('logs:batch', { processName: 'gateway', type: 'stdout', timestamp: 3, lines: ['old-proc'] }))
    rerender({ processName: 'engine-coinbase' })
    act(() => vi.advanceTimersByTime(100))
    expect(result.current.logs).toEqual([])
  })

  it('preserves order and unique ids when mixing logs:batch and legacy logs:line events', () => {
    const { result } = renderHook(() => useLogStream('gateway', { lines: 100 }))
    act(() => {
      fire('logs:batch', { processName: 'gateway', type: 'stdout', timestamp: 1, lines: ['b1', 'b2'] })
      fire('logs:line', { processName: 'gateway', type: 'stderr', timestamp: 2, line: 'legacy-1' })
      fire('logs:batch', { processName: 'gateway', type: 'stderr', timestamp: 3, lines: ['b3'] })
    })
    act(() => vi.advanceTimersByTime(100))
    expect(result.current.logs.map((entry) => ({ line: entry.line, type: entry.type, timestamp: entry.timestamp }))).toEqual([
      { line: 'b1', type: 'stdout', timestamp: 1 },
      { line: 'b2', type: 'stdout', timestamp: 1 },
      { line: 'legacy-1', type: 'stderr', timestamp: 2 },
      { line: 'b3', type: 'stderr', timestamp: 3 },
    ])
    expect(new Set(result.current.logs.map((entry) => entry.id)).size).toBe(4)
  })
})
