import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'

import { useLogStream } from '../src/hooks/useLogStream'
import { formatDateTime } from '../src/utils/format.mjs'
import { fakeRealtime } from './fixtures/fakeRealtime'

let socket
const fire = (event, data) => socket.emit(event, data)

// Lines are batched and flushed on a 100ms timer, so the helper advances
// fake timers past one flush window after each line.
function line(lineText, type = 'out') {
  act(() => {
    fire('logs:line', { processName: 'gateway', line: lineText, type, timestamp: 1 })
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

  it('precomputes formattedTime and lineLower on ingest and tracks errorCount across bursts, eviction, and clear', () => {
    const { result } = renderHook(() => useLogStream('gateway', { lines: 10 }))
    expect(result.current.errorCount).toBe(0)

    const ts = '2026-12-24T19:00:02.250Z'
    act(() => {
      // First 100 lines: 60 stderr, 40 stdout
      for (let i = 0; i < 100; i += 1) {
        fire('logs:line', {
          processName: 'gateway',
          line: i < 60 ? `[ERROR] Failure #${i}` : `[INFO] Heartbeat #${i}`,
          type: i < 60 ? 'stderr' : 'stdout',
          timestamp: ts,
        })
      }
      vi.advanceTimersByTime(100)
    })

    expect(result.current.logs).toHaveLength(100)
    expect(result.current.errorCount).toBe(60)
    expect(result.current.logs[0].formattedTime).toBe(formatDateTime(ts, 'logTime'))
    expect(result.current.logs[0].lineLower).toBe('[error] failure #0')
    expect(result.current.logs[60].lineLower).toBe('[info] heartbeat #60')

    // Push 1950 more lines (all stdout except the last 15 stderr):
    // total 2050 -> evicts first 50 lines (all 50 were stderr).
    // Remaining errors = 60 - 50 + 15 = 25.
    act(() => {
      for (let i = 0; i < 1950; i += 1) {
        const isErr = i >= 1935
        fire('logs:line', {
          processName: 'gateway',
          line: isErr ? `[ERROR] Tail #${i}` : `[INFO] Fill #${i}`,
          type: isErr ? 'stderr' : 'stdout',
          timestamp: ts,
        })
      }
      vi.advanceTimersByTime(100)
    })

    expect(result.current.logs).toHaveLength(2000)
    expect(result.current.errorCount).toBe(25)
    expect(result.current.logs.filter((e) => e.type === 'stderr')).toHaveLength(25)

    // Single burst > MAX_LINES (2020 lines, every 2nd is stderr -> 1010 stderr in burst,
    // first 20 evicted -> 10 stderr evicted -> 1000 stderr kept).
    act(() => {
      for (let i = 0; i < 2020; i += 1) {
        fire('logs:line', {
          processName: 'gateway',
          line: `Burst ${i}`,
          type: i % 2 === 0 ? 'stderr' : 'stdout',
          timestamp: ts,
        })
      }
      vi.advanceTimersByTime(100)
    })

    expect(result.current.logs).toHaveLength(2000)
    expect(result.current.errorCount).toBe(1000)
    expect(result.current.logs.filter((e) => e.type === 'stderr')).toHaveLength(1000)

    // Clear resets both logs and errorCount
    act(() => result.current.clear())
    expect(result.current.logs).toEqual([])
    expect(result.current.errorCount).toBe(0)
  })

  it('drops lines still waiting for a flush when cleared', () => {
    const { result } = renderHook(() => useLogStream('gateway', { lines: 10 }))
    act(() => fire('logs:line', { processName: 'gateway', line: 'pending', type: 'stderr', timestamp: 1 }))
    act(() => result.current.clear())
    act(() => vi.advanceTimersByTime(100))
    expect(result.current.logs).toEqual([])
    expect(result.current.errorCount).toBe(0)
  })
})

describe('useLogStream subscription buffer', () => {
  it('resets replayed lines and errorCount on tail change, reconnect, and retry', () => {
    const { result, rerender } = renderHook(({ lines }) => useLogStream('gateway', { lines }), { initialProps: { lines: 10 } })
    line('first subscription', 'stderr')
    expect(result.current.logs.map((entry) => entry.line)).toEqual(['first subscription'])
    expect(result.current.errorCount).toBe(1)

    rerender({ lines: 20 })
    expect(result.current.logs).toEqual([])
    expect(result.current.errorCount).toBe(0)
    line('tail replay', 'stderr')
    expect(result.current.logs.map((entry) => entry.line)).toEqual(['tail replay'])
    expect(result.current.errorCount).toBe(1)

    act(() => socket.reconnect())
    expect(result.current.logs).toEqual([])
    expect(result.current.errorCount).toBe(0)
    line('reconnect replay', 'stderr')
    expect(result.current.logs.map((entry) => entry.line)).toEqual(['reconnect replay'])
    expect(result.current.errorCount).toBe(1)

    act(() => fire('logs:terminal', { processName: 'gateway', reason: 'exited' }))
    act(() => result.current.retry())
    expect(result.current.logs).toEqual([])
    expect(result.current.errorCount).toBe(0)
    line('retry replay')
    expect(result.current.logs.map((entry) => entry.line)).toEqual(['retry replay'])
    expect(result.current.errorCount).toBe(0)

    act(() => result.current.clear())
    expect(result.current.logs).toEqual([])
    expect(result.current.errorCount).toBe(0)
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
