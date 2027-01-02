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

  it('precomputes formattedTime and lineLower on logs:batch ingest and tracks errorCount across bursts, eviction, and clear', () => {
    const { result } = renderHook(() => useLogStream('gateway', { lines: 2000 }))
    expect(result.current.errorCount).toBe(0)

    const ts1 = '2026-12-24T19:00:02.250Z'
    const ts2 = '2026-12-24T19:00:03.500Z'
    act(() => {
      // First 100 lines via batches: 60 stderr, 40 stdout
      fire('logs:batch', {
        processName: 'gateway',
        type: 'stderr',
        timestamp: ts1,
        lines: Array.from({ length: 60 }, (_, i) => `[ERROR] Batch failure #${i}`),
      })
      fire('logs:batch', {
        processName: 'gateway',
        type: 'stdout',
        timestamp: ts2,
        lines: Array.from({ length: 40 }, (_, i) => `[INFO] Batch heartbeat #${i}`),
      })
      vi.advanceTimersByTime(100)
    })

    expect(result.current.logs).toHaveLength(100)
    expect(result.current.errorCount).toBe(60)
    expect(result.current.logs[0].formattedTime).toBe(formatDateTime(ts1, 'logTime'))
    expect(result.current.logs[0].lineLower).toBe('[error] batch failure #0')
    expect(result.current.logs[60].formattedTime).toBe(formatDateTime(ts2, 'logTime'))
    expect(result.current.logs[60].lineLower).toBe('[info] batch heartbeat #0')

    // Push 1950 more lines via batches (1935 stdout, then 15 stderr):
    // total 2050 -> evicts first 50 lines (all 50 were stderr).
    // Remaining errors = 60 - 50 + 15 = 25.
    act(() => {
      fire('logs:batch', {
        processName: 'gateway',
        type: 'stdout',
        timestamp: ts2,
        lines: Array.from({ length: 1935 }, (_, i) => `[INFO] Fill #${i}`),
      })
      fire('logs:batch', {
        processName: 'gateway',
        type: 'stderr',
        timestamp: ts2,
        lines: Array.from({ length: 15 }, (_, i) => `[ERROR] Tail #${i}`),
      })
      vi.advanceTimersByTime(100)
    })

    expect(result.current.logs).toHaveLength(2000)
    expect(result.current.errorCount).toBe(25)
    expect(result.current.logs.filter((e) => e.type === 'stderr')).toHaveLength(25)

    // Single batch burst > MAX_LINES (2020 stderr lines -> 20 evicted -> 2000 stderr kept)
    act(() => {
      fire('logs:batch', {
        processName: 'gateway',
        type: 'stderr',
        timestamp: ts2,
        lines: Array.from({ length: 2020 }, (_, i) => `[ERROR] Flood #${i}`),
      })
      vi.advanceTimersByTime(100)
    })

    expect(result.current.logs).toHaveLength(2000)
    expect(result.current.errorCount).toBe(2000)
    expect(result.current.logs[0].lineLower).toBe('[error] flood #20')
    expect(result.current.logs[0].formattedTime).toBe(formatDateTime(ts2, 'logTime'))

    // Clear resets both logs and errorCount
    act(() => result.current.clear())
    expect(result.current.logs).toEqual([])
    expect(result.current.errorCount).toBe(0)
  })

  it('preserves order, precomputed fields, errorCount, and unique ids when mixing logs:batch and legacy logs:line events', () => {
    const { result } = renderHook(() => useLogStream('gateway', { lines: 100 }))
    act(() => {
      fire('logs:batch', { processName: 'gateway', type: 'stdout', timestamp: 1, lines: ['B1', 'B2'] })
      fire('logs:line', { processName: 'gateway', type: 'stderr', timestamp: 2, line: 'Legacy-1' })
      fire('logs:batch', { processName: 'gateway', type: 'stderr', timestamp: 3, lines: ['B3'] })
    })
    act(() => vi.advanceTimersByTime(100))
    expect(result.current.logs.map((entry) => ({
      line: entry.line,
      lineLower: entry.lineLower,
      formattedTime: entry.formattedTime,
      type: entry.type,
      timestamp: entry.timestamp,
    }))).toEqual([
      { line: 'B1', lineLower: 'b1', formattedTime: formatDateTime(1, 'logTime'), type: 'stdout', timestamp: 1 },
      { line: 'B2', lineLower: 'b2', formattedTime: formatDateTime(1, 'logTime'), type: 'stdout', timestamp: 1 },
      { line: 'Legacy-1', lineLower: 'legacy-1', formattedTime: formatDateTime(2, 'logTime'), type: 'stderr', timestamp: 2 },
      { line: 'B3', lineLower: 'b3', formattedTime: formatDateTime(3, 'logTime'), type: 'stderr', timestamp: 3 },
    ])
    expect(result.current.errorCount).toBe(2)
    expect(new Set(result.current.logs.map((entry) => entry.id)).size).toBe(4)
  })

  it('tracks cumulative evictedCount across bursts and resets it on clear, tail change, reconnect, and retry', () => {
    const { result, rerender } = renderHook(
      ({ lines }) => useLogStream('gateway', { lines }),
      { initialProps: { lines: 500 } },
    )
    expect(result.current.evictedCount).toBe(0)

    // First 2000 lines: no eviction yet
    act(() => {
      fire('logs:batch', {
        processName: 'gateway',
        type: 'stdout',
        timestamp: 1,
        lines: Array.from({ length: 2000 }, (_, i) => `line-${i}`),
      })
      vi.advanceTimersByTime(100)
    })
    expect(result.current.logs).toHaveLength(2000)
    expect(result.current.evictedCount).toBe(0)

    // Append 50 more lines -> 50 evicted
    act(() => {
      for (let i = 0; i < 50; i += 1) {
        fire('logs:line', { processName: 'gateway', type: 'stdout', timestamp: 2, line: `burst-a-${i}` })
      }
      vi.advanceTimersByTime(100)
    })
    expect(result.current.logs).toHaveLength(2000)
    expect(result.current.evictedCount).toBe(50)

    // Append 25 more via batch -> 75 cumulative evicted
    act(() => {
      fire('logs:batch', {
        processName: 'gateway',
        type: 'stderr',
        timestamp: 3,
        lines: Array.from({ length: 25 }, (_, i) => `burst-b-${i}`),
      })
      vi.advanceTimersByTime(100)
    })
    expect(result.current.evictedCount).toBe(75)

    // clear() resets evictedCount
    act(() => result.current.clear())
    expect(result.current.evictedCount).toBe(0)

    // Evict again, then tail change resets evictedCount
    act(() => {
      fire('logs:batch', {
        processName: 'gateway',
        type: 'stdout',
        timestamp: 4,
        lines: Array.from({ length: 2010 }, (_, i) => `tail-${i}`),
      })
      vi.advanceTimersByTime(100)
    })
    expect(result.current.evictedCount).toBe(10)
    rerender({ lines: 1000 })
    expect(result.current.evictedCount).toBe(0)

    // Evict again, then reconnect resets evictedCount
    act(() => {
      fire('logs:batch', {
        processName: 'gateway',
        type: 'stdout',
        timestamp: 5,
        lines: Array.from({ length: 2005 }, (_, i) => `reconn-${i}`),
      })
      vi.advanceTimersByTime(100)
    })
    expect(result.current.evictedCount).toBe(5)
    act(() => socket.reconnect())
    expect(result.current.evictedCount).toBe(0)

    // Evict again, then retry resets evictedCount
    act(() => {
      fire('logs:batch', {
        processName: 'gateway',
        type: 'stdout',
        timestamp: 6,
        lines: Array.from({ length: 2008 }, (_, i) => `retry-${i}`),
      })
      vi.advanceTimersByTime(100)
    })
    expect(result.current.evictedCount).toBe(8)
    act(() => result.current.retry())
    expect(result.current.evictedCount).toBe(0)
  })

  it('tracks high-water maxLineChars across logs:line, logs:batch, and eviction, and resets on clear, tail change, reconnect, and retry', () => {
    const { result, rerender } = renderHook(
      ({ lines }) => useLogStream('gateway', { lines }),
      { initialProps: { lines: 500 } },
    )
    expect(result.current.maxLineChars).toBe(0)

    const ts = '2026-12-24T19:00:02.250Z'
    const timeLen = formatDateTime(ts, 'logTime').length

    // Single line ingest
    act(() => {
      fire('logs:line', { processName: 'gateway', type: 'stdout', timestamp: ts, line: 'A'.repeat(40) })
      vi.advanceTimersByTime(100)
    })
    expect(result.current.maxLineChars).toBe(timeLen + 40)

    // Batch ingest with a wider line advances high-water mark
    act(() => {
      fire('logs:batch', {
        processName: 'gateway',
        type: 'stdout',
        timestamp: ts,
        lines: ['short', 'W'.repeat(250), 'medium line'],
      })
      vi.advanceTimersByTime(100)
    })
    expect(result.current.maxLineChars).toBe(timeLen + 250)

    // Evicting the 250-char line with 2,000 shorter lines keeps the high-water mark
    act(() => {
      fire('logs:batch', {
        processName: 'gateway',
        type: 'stdout',
        timestamp: ts,
        lines: Array.from({ length: 2000 }, (_, i) => `short-${i}`),
      })
      vi.advanceTimersByTime(100)
    })
    expect(result.current.logs).toHaveLength(2000)
    expect(result.current.maxLineChars).toBe(timeLen + 250)

    // clear() resets maxLineChars and drops pending wide lines before flush
    act(() => {
      fire('logs:line', { processName: 'gateway', type: 'stdout', timestamp: ts, line: 'Z'.repeat(400) })
    })
    act(() => result.current.clear())
    act(() => vi.advanceTimersByTime(100))
    expect(result.current.maxLineChars).toBe(0)

    // Tail change resets maxLineChars
    act(() => {
      fire('logs:line', { processName: 'gateway', type: 'stdout', timestamp: ts, line: 'B'.repeat(80) })
      vi.advanceTimersByTime(100)
    })
    expect(result.current.maxLineChars).toBe(timeLen + 80)
    rerender({ lines: 1000 })
    expect(result.current.maxLineChars).toBe(0)

    // Reconnect resets maxLineChars
    act(() => {
      fire('logs:line', { processName: 'gateway', type: 'stdout', timestamp: ts, line: 'C'.repeat(90) })
      vi.advanceTimersByTime(100)
    })
    expect(result.current.maxLineChars).toBe(timeLen + 90)
    act(() => socket.reconnect())
    expect(result.current.maxLineChars).toBe(0)

    // Retry resets maxLineChars
    act(() => {
      fire('logs:line', { processName: 'gateway', type: 'stdout', timestamp: ts, line: 'D'.repeat(70) })
      vi.advanceTimersByTime(100)
    })
    expect(result.current.maxLineChars).toBe(timeLen + 70)
    act(() => result.current.retry())
    expect(result.current.maxLineChars).toBe(0)
  })

  it('preserves raw non-string or nullish lines while coercing lineLower and maxLineChars, and schedules no timer for empty batches', () => {
    const { result } = renderHook(() => useLogStream('gateway', { lines: 100 }))
    const ts = '2026-12-24T19:00:02.250Z'
    const timeLen = formatDateTime(ts, 'logTime').length

    // Empty batch must not schedule a flush timer
    const timersBefore = vi.getTimerCount()
    act(() => {
      fire('logs:batch', { processName: 'gateway', type: 'stdout', timestamp: ts, lines: [] })
    })
    expect(vi.getTimerCount()).toBe(timersBefore)

    act(() => {
      fire('logs:line', { processName: 'gateway', type: 'stdout', timestamp: ts })
      fire('logs:batch', { processName: 'gateway', type: 'stderr', timestamp: ts, lines: [null, 123456] })
    })
    expect(vi.getTimerCount()).toBe(timersBefore + 1)

    act(() => vi.advanceTimersByTime(100))
    expect(result.current.logs.map((entry) => ({
      line: entry.line,
      lineLower: entry.lineLower,
      type: entry.type,
    }))).toEqual([
      { line: undefined, lineLower: '', type: 'stdout' },
      { line: null, lineLower: '', type: 'stderr' },
      { line: 123456, lineLower: '123456', type: 'stderr' },
    ])
    expect(result.current.maxLineChars).toBe(timeLen + 6)
    expect(result.current.errorCount).toBe(2)
  })
})

describe('useLogStream subscription and flush token scoping', () => {
  const framesByEvent = (event) => socket.frames.filter((f) => f.t === 'event' && f.e === event)

  it('keeps stream healthy across rapid A -> B -> A switches when delayed events arrive from prior tokens', () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { result, rerender } = renderHook(
        ({ processName }) => useLogStream(processName, { lines: 500 }),
        { initialProps: { processName: 'proc-a' } },
      )

      const subA1 = framesByEvent('logs:subscribe')[0].p.subscriptionId
      expect(typeof subA1).toBe('number')
      act(() => fire('logs:subscribed', { processName: 'proc-a', subscriptionId: subA1 }))
      expect(result.current.subscribed).toBe(true)

      // Switch A -> B
      rerender({ processName: 'proc-b' })
      const unsubA1 = framesByEvent('logs:unsubscribe')[0].p
      expect(unsubA1).toEqual({ processName: 'proc-a', subscriptionId: subA1 })
      const subB = framesByEvent('logs:subscribe')[1].p.subscriptionId
      expect(subB).toBeGreaterThan(subA1)

      // Confirm B, then deliver delayed events from A1 — B must stay Streaming with zero stale lines/errors.
      act(() => {
        fire('logs:subscribed', { processName: 'proc-b', subscriptionId: subB })
        fire('logs:unsubscribed', { processName: 'proc-a', subscriptionId: subA1 })
        fire('logs:error', { operation: 'subscribe', processName: 'proc-a', subscriptionId: subA1, error: 'stale A error' })
        fire('logs:terminal', { processName: 'proc-a', subscriptionId: subA1, reason: 'error', message: 'stale terminal' })
        fire('logs:batch', { processName: 'proc-a', subscriptionId: subA1, type: 'stdout', timestamp: 1, lines: ['stale-a'] })
        vi.advanceTimersByTime(100)
      })
      expect(result.current.subscribed).toBe(true)
      expect(result.current.error).toBeNull()
      expect(result.current.terminal).toBeNull()
      expect(result.current.logs).toEqual([])

      // Switch B -> A (second generation of proc-a)
      rerender({ processName: 'proc-a' })
      const subA2 = framesByEvent('logs:subscribe')[2].p.subscriptionId
      expect(subA2).toBeGreaterThan(subB)

      act(() => {
        fire('logs:subscribed', { processName: 'proc-a', subscriptionId: subA2 })
        // Delayed events from the first proc-a generation (subA1) must be ignored.
        fire('logs:unsubscribed', { processName: 'proc-a', subscriptionId: subA1 })
        fire('logs:error', { operation: 'subscribe', processName: 'proc-a', subscriptionId: subA1, error: 'late A1 error' })
        fire('logs:batch', { processName: 'proc-a', subscriptionId: subA1, type: 'stdout', timestamp: 2, lines: ['from-a1'] })
        fire('logs:batch', { processName: 'proc-a', subscriptionId: subA2, type: 'stdout', timestamp: 3, lines: ['from-a2'] })
        vi.advanceTimersByTime(100)
      })

      expect(result.current.subscribed).toBe(true)
      expect(result.current.error).toBeNull()
      expect(result.current.logs.map((entry) => entry.line)).toEqual(['from-a2'])
    } finally {
      consoleErrorSpy.mockRestore()
    }
  })

  it('ignores delayed events from earlier tokens after changing lines or calling retry()', () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { result, rerender } = renderHook(
        ({ lines }) => useLogStream('gateway', { lines }),
        { initialProps: { lines: 500 } },
      )
      const sub1 = framesByEvent('logs:subscribe')[0].p.subscriptionId
      act(() => fire('logs:subscribed', { processName: 'gateway', subscriptionId: sub1 }))
      expect(result.current.subscribed).toBe(true)

      // Change tail length 500 -> 1000
      rerender({ lines: 1000 })
      const sub2 = framesByEvent('logs:subscribe')[1].p.subscriptionId
      expect(sub2).toBeGreaterThan(sub1)

      act(() => {
        fire('logs:subscribed', { processName: 'gateway', subscriptionId: sub2 })
        fire('logs:unsubscribed', { processName: 'gateway', subscriptionId: sub1 })
        fire('logs:error', { operation: 'subscribe', processName: 'gateway', subscriptionId: sub1, error: 'old tail error' })
        fire('logs:batch', { processName: 'gateway', subscriptionId: sub1, type: 'stdout', timestamp: 1, lines: ['stale-500'] })
        vi.advanceTimersByTime(100)
      })
      expect(result.current.subscribed).toBe(true)
      expect(result.current.error).toBeNull()
      expect(result.current.logs).toEqual([])

      // Retry advances token again
      act(() => result.current.retry())
      const sub3 = framesByEvent('logs:subscribe')[2].p.subscriptionId
      expect(sub3).toBeGreaterThan(sub2)

      act(() => {
        fire('logs:subscribed', { processName: 'gateway', subscriptionId: sub3 })
        fire('logs:unsubscribed', { processName: 'gateway', subscriptionId: sub2 })
        fire('logs:error', { operation: 'subscribe', processName: 'gateway', subscriptionId: sub2, error: 'pre-retry error' })
        fire('logs:batch', { processName: 'gateway', subscriptionId: sub2, type: 'stdout', timestamp: 2, lines: ['stale-retry'] })
        fire('logs:batch', { processName: 'gateway', subscriptionId: sub3, type: 'stdout', timestamp: 3, lines: ['fresh-retry'] })
        vi.advanceTimersByTime(100)
      })
      expect(result.current.subscribed).toBe(true)
      expect(result.current.error).toBeNull()
      expect(result.current.logs.map((entry) => entry.line)).toEqual(['fresh-retry'])
    } finally {
      consoleErrorSpy.mockRestore()
    }
  })

  it('isolates flush errors from stream status and ignores stale requestId completions', () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { result } = renderHook(() => useLogStream('gateway', { lines: 500 }))
      const sub1 = framesByEvent('logs:subscribe')[0].p.subscriptionId
      act(() => fire('logs:subscribed', { processName: 'gateway', subscriptionId: sub1 }))
      expect(result.current.subscribed).toBe(true)

      // Start first flush
      act(() => result.current.flush())
      const req1 = framesByEvent('logs:flush')[0].p.requestId
      expect(typeof req1).toBe('number')
      expect(result.current.flushing).toBe(true)

      // A stale subscribe error from an earlier token must not abort the pending flush.
      act(() => {
        fire('logs:error', { operation: 'subscribe', processName: 'gateway', subscriptionId: sub1 - 1, error: 'stale sub error' })
      })
      expect(result.current.flushing).toBe(true)
      expect(result.current.subscribed).toBe(true)

      // A flush error for a mismatched requestId must be ignored.
      act(() => {
        fire('logs:error', { operation: 'flush', processName: 'gateway', requestId: req1 + 99, error: 'wrong req' })
      })
      expect(result.current.flushing).toBe(true)

      // Matching flush error settles only the flush and keeps stream subscribed with no stream error.
      act(() => {
        fire('logs:error', { operation: 'flush', processName: 'gateway', requestId: req1, error: 'Invalid process: gateway' })
      })
      expect(result.current.flushing).toBe(false)
      expect(result.current.flushResult).toEqual({ success: false, reason: 'Invalid process: gateway' })
      expect(result.current.subscribed).toBe(true)
      expect(result.current.error).toBeNull()

      // Start a second flush; a stale logs:flushed carrying req1 must be ignored.
      act(() => result.current.flush())
      const req2 = framesByEvent('logs:flush')[1].p.requestId
      expect(req2).toBeGreaterThan(req1)

      act(() => {
        fire('logs:flushed', { processName: 'gateway', requestId: req1, success: true })
      })
      expect(result.current.flushing).toBe(true)

      act(() => {
        fire('logs:flushed', { processName: 'gateway', requestId: req2, success: true })
      })
      expect(result.current.flushing).toBe(false)
      expect(result.current.flushResult).toEqual({ success: true, reason: undefined })
    } finally {
      consoleErrorSpy.mockRestore()
    }
  })

  it('allocates fresh tokens across same-process remounts and ignores delayed events from the unmounted instance', () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      // Mount #1 for gateway: subscribe + start flush
      const first = renderHook(() => useLogStream('gateway', { lines: 500 }))
      const sub1 = framesByEvent('logs:subscribe')[0].p.subscriptionId
      act(() => fire('logs:subscribed', { processName: 'gateway', subscriptionId: sub1 }))
      expect(first.result.current.subscribed).toBe(true)

      act(() => first.result.current.flush())
      const req1 = framesByEvent('logs:flush')[0].p.requestId
      expect(first.result.current.flushing).toBe(true)

      // Unmount #1 (e.g. route change or keyed remount on the same shared realtime socket)
      first.unmount()
      expect(framesByEvent('logs:unsubscribe')[0].p).toEqual({ processName: 'gateway', subscriptionId: sub1 })

      // Remount #2 for the same process on the same shared socket
      const second = renderHook(() => useLogStream('gateway', { lines: 500 }))
      const sub2 = framesByEvent('logs:subscribe')[1].p.subscriptionId
      expect(sub2).toBeGreaterThan(sub1)

      act(() => fire('logs:subscribed', { processName: 'gateway', subscriptionId: sub2 }))
      expect(second.result.current.subscribed).toBe(true)

      act(() => second.result.current.flush())
      const req2 = framesByEvent('logs:flush')[1].p.requestId
      expect(req2).toBeGreaterThan(req1)
      expect(second.result.current.flushing).toBe(true)

      // Delayed batch, lifecycle, error, and flush replies from mount #1 must all be ignored.
      act(() => {
        fire('logs:batch', { processName: 'gateway', subscriptionId: sub1, type: 'stdout', timestamp: 1, lines: ['stale-mount-1'] })
        fire('logs:line', { processName: 'gateway', subscriptionId: sub1, type: 'stdout', timestamp: 1, line: 'stale-line-1' })
        fire('logs:unsubscribed', { processName: 'gateway', subscriptionId: sub1 })
        fire('logs:terminal', { processName: 'gateway', subscriptionId: sub1, reason: 'error', message: 'stale terminal' })
        fire('logs:error', { operation: 'subscribe', processName: 'gateway', subscriptionId: sub1, error: 'stale sub error' })
        fire('logs:error', { operation: 'flush', processName: 'gateway', requestId: req1, error: 'stale flush error' })
        fire('logs:flushed', { processName: 'gateway', requestId: req1, success: true })
        vi.advanceTimersByTime(100)
      })

      expect(second.result.current.subscribed).toBe(true)
      expect(second.result.current.error).toBeNull()
      expect(second.result.current.terminal).toBeNull()
      expect(second.result.current.logs).toEqual([])
      expect(second.result.current.flushing).toBe(true)
      expect(second.result.current.flushResult).toBeNull()

      // Fresh batch and flush completion for mount #2 are applied normally.
      act(() => {
        fire('logs:batch', { processName: 'gateway', subscriptionId: sub2, type: 'stdout', timestamp: 2, lines: ['fresh-mount-2'] })
        fire('logs:flushed', { processName: 'gateway', requestId: req2, success: true })
        vi.advanceTimersByTime(100)
      })

      expect(second.result.current.subscribed).toBe(true)
      expect(second.result.current.logs.map((entry) => entry.line)).toEqual(['fresh-mount-2'])
      expect(second.result.current.flushing).toBe(false)
      expect(second.result.current.flushResult).toEqual({ success: true, reason: undefined })
    } finally {
      consoleErrorSpy.mockRestore()
    }
  })
})
