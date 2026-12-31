import { describe, expect, it } from 'vitest'
import {
  INTERVALS, RANGES, buildSlots, contractBounds, freshness, isAllowed, mergeByT, priceMoves, updateSlots,
} from '../src/utils/btcSeconds.mjs'

const T0 = 1_800_000_000_000
const at = (sec) => T0 + sec * 1000
const bar = (sec, over = {}) => ({ t: at(sec), open: 100, high: 100, low: 100, close: 100, buyVolume: 0, sellVolume: 0, trades: 0, ...over })

describe('isAllowed', () => {
  it('never shows more than 300 candles', () => {
    const allowed = INTERVALS.flatMap(i => RANGES.filter(r => isAllowed(i, r)).map(r => [i, r]))
    expect(allowed).toEqual([
      [1, 300], [5, 300], [5, 900], [15, 300], [15, 900], [15, 3600], [30, 300], [30, 900], [30, 3600],
    ])
  })
})

describe('mergeByT', () => {
  it('lets incoming entries win, sorts, and drops entries before the cutoff', () => {
    expect(mergeByT([{ t: 1 }, { t: 2, v: 'old' }, { t: 4 }], [{ t: 3 }, { t: 2, v: 'new' }], 2))
      .toEqual([{ t: 2, v: 'new' }, { t: 3 }, { t: 4 }])
  })

  it('handles ordered live pushes, tail replacement, and cutoff pruning', () => {
    const existing = [bar(0, { close: 100 }), bar(1, { close: 101 }), bar(2, { close: 102 })]
    const incoming = [bar(2, { close: 105 }), bar(3, { close: 106 })]
    expect(mergeByT(existing, incoming, at(1))).toEqual([
      bar(1, { close: 101 }),
      bar(2, { close: 105 }),
      bar(3, { close: 106 }),
    ])
    expect(mergeByT(existing, [], at(2))).toEqual([bar(2, { close: 102 })])
    expect(mergeByT(existing, [bar(0, { close: 99 }), bar(3, { close: 107 })], at(1))).toEqual([
      bar(1, { close: 101 }),
      bar(2, { close: 102 }),
      bar(3, { close: 107 }),
    ])
  })

  it('falls back to a sorted merge for out-of-order reconnect snapshots and gaps', () => {
    const existing = [bar(1, { close: 101 }), bar(5, { close: 105 })]
    const snapshot = [bar(4, { close: 104 }), bar(2, { close: 102 }), bar(5, { close: 150 }), bar(0, { close: 90 })]
    expect(mergeByT(existing, snapshot, at(1))).toEqual([
      bar(1, { close: 101 }),
      bar(2, { close: 102 }),
      bar(4, { close: 104 }),
      bar(5, { close: 150 }),
    ])
  })

  it('preserves the existing array reference when nothing is added or pruned', () => {
    const existing = [bar(10, { close: 101 }), bar(11, { close: 102 })]
    expect(mergeByT(existing, [], at(10))).toBe(existing)
    expect(mergeByT(existing, [bar(5, { close: 99 })], at(10))).toBe(existing)
  })
})

describe('buildSlots', () => {
  it('combines 1s bars into the interval', () => {
    const bars = [
      bar(0, { open: 10, high: 12, low: 9, close: 11, buyVolume: 1, sellVolume: 2 }),
      bar(3, { open: 11, high: 20, low: 11, close: 15, buyVolume: 3, sellVolume: 4 }),
      bar(4, { open: 15, high: 16, low: 5, close: 6, buyVolume: 5, sellVolume: 6 }),
    ]
    const slots = buildSlots({ bars, index: [{ t: at(1), value: 50 }, { t: at(4), value: 51 }], interval: 5, range: 300, nowMs: at(4) + 500 })
    expect(slots).toHaveLength(60)
    expect(slots.at(-1)).toMatchObject({ t: at(0), open: 10, high: 20, low: 5, close: 6, buyVolume: 9, sellVolume: 12, indexValue: 51 })
  })

  it('leaves empty slots null so a gap stays a gap', () => {
    const slots = buildSlots({ bars: [bar(0)], index: [], interval: 1, range: 300, nowMs: at(2) })
    expect(slots).toHaveLength(300)
    expect(slots.at(-3).close).toBe(100)
    expect(slots.at(-2)).toMatchObject({ open: null, high: null, low: null, close: null, buyVolume: 0, sellVolume: 0, indexValue: null })
  })

  it('keeps growing the trailing gap while nothing arrives', () => {
    const slots = buildSlots({ bars: [bar(0)], index: [], interval: 1, range: 300, nowMs: at(4) + 900 })
    expect(slots.slice(-4).every(s => s.close === null)).toBe(true)
    expect(slots.at(-5).close).toBe(100)
  })

  it('still shows the newest bars when the gateway clock is behind the exchange', () => {
    const slots = buildSlots({ bars: [bar(0), bar(4)], index: [], interval: 1, range: 300, nowMs: at(0) })
    expect(slots.at(-1)).toMatchObject({ t: at(4), close: 100 })
    expect(slots.at(-5)).toMatchObject({ t: at(0), close: 100 })
  })

  it('numbers slots and ignores data outside the range', () => {
    const slots = buildSlots({ bars: [bar(-400), bar(0)], index: [{ t: at(-400), value: 1 }], interval: 1, range: 300, nowMs: at(0) })
    expect(slots.map(s => s.chartIndex)).toEqual(Array.from({ length: 300 }, (_, i) => i))
    expect(slots.filter(s => s.close !== null)).toHaveLength(1)
    expect(slots.some(s => s.indexValue !== null)).toBe(false)
  })

  it('handles unsorted bars and index points and preserves zero or negative OHLCV values', () => {
    const bars = [
      bar(6, { open: 20, high: 25, low: 18, close: 22, buyVolume: 2, sellVolume: 1 }),
      bar(1, { open: 0, high: 0, low: -5, close: 0, buyVolume: 1, sellVolume: 2 }),
      bar(5, { open: 19, high: 21, low: 17, close: 20, buyVolume: 3, sellVolume: 4 }),
      bar(3, { open: 2, high: 4, low: -2, close: 1, buyVolume: 5, sellVolume: 6 }),
    ]
    const index = [
      { t: at(7), value: 22.5 },
      { t: at(2), value: 0.5 },
      { t: at(5), value: 20.5 },
    ]
    const slots = buildSlots({ bars, index, interval: 5, range: 300, nowMs: at(9) })
    expect(slots.at(-2)).toMatchObject({
      t: at(0), open: 0, high: 4, low: -5, close: 1, buyVolume: 6, sellVolume: 8, indexValue: 0.5,
    })
    expect(slots.at(-1)).toMatchObject({
      t: at(5), open: 20, high: 25, low: 17, close: 20, buyVolume: 5, sellVolume: 5, indexValue: 20.5,
    })
  })
})

describe('updateSlots', () => {
  it('matches buildSlots on live 1s bar replacements without double-counting volume and reuses unchanged slots', () => {
    let bars = [
      bar(0, { open: 100, high: 102, low: 99, close: 101, buyVolume: 1, sellVolume: 2 }),
      bar(1, { open: 101, high: 103, low: 100, close: 102, buyVolume: 0.5, sellVolume: 0.25 }),
    ]
    let index = [{ t: at(0), value: 100.5 }, { t: at(1), value: 101.5 }]
    let slots = buildSlots({ bars, index, interval: 1, range: 300, nowMs: at(1) })
    const untouchedBefore = slots[0]
    const prevSecondBefore = slots.at(-2)

    // Simulate 4 Hz replacements of the current 1s bar (t = at(1)).
    for (let tick = 1; tick <= 4; tick++) {
      const updated = bar(1, {
        open: 101,
        high: 103 + tick,
        low: 100 - tick * 0.5,
        close: 102 + tick * 0.5,
        buyVolume: 0.5 * (tick + 1),
        sellVolume: 0.25 * (tick + 1),
      })
      bars = mergeByT(bars, [updated], at(1) - 300_000)
      index = mergeByT(index, [{ t: at(1), value: 101.5 + tick }], at(1) - 300_000)
      slots = updateSlots(slots, {
        bars,
        index,
        interval: 1,
        range: 300,
        nowMs: at(1),
        dirty: { full: false, minT: at(1), maxT: at(1) },
      })
      expect(slots).toEqual(buildSlots({ bars, index, interval: 1, range: 300, nowMs: at(1) }))
      expect(slots[0]).toBe(untouchedBefore)
      expect(slots.at(-2)).toBe(prevSecondBefore)
    }
  })

  it('matches buildSlots across multi-second intervals, slot shifts, and gaps', () => {
    let bars = Array.from({ length: 40 }, (_, i) => bar(i, {
      open: 100 + i, high: 105 + i, low: 95 + i, close: 102 + i, buyVolume: 0.4, sellVolume: 0.3,
    })).filter((_, i) => i % 7 !== 0)
    let index = Array.from({ length: 40 }, (_, i) => ({ t: at(i), value: 101 + i }))
    let slots = buildSlots({ bars, index, interval: 5, range: 300, nowMs: at(39) })

    // Advance 25 seconds with gaps, 4 Hz replacements, and clock-only ticks.
    for (let sec = 40; sec < 65; sec++) {
      const nowMs = at(sec)
      if (sec % 4 === 0) {
        // Clock-only shift with no new trades (creates gaps).
        slots = updateSlots(slots, {
          bars,
          index,
          interval: 5,
          range: 300,
          nowMs,
          dirty: { full: false, minT: null, maxT: null },
        })
      } else {
        bars = mergeByT(bars, [bar(sec, {
          open: 140 + sec, high: 145 + sec, low: 138 + sec, close: 142 + sec, buyVolume: 1.2, sellVolume: 0.8,
        })], nowMs - 300_000)
        index = mergeByT(index, [{ t: at(sec), value: 141 + sec }], nowMs - 300_000)
        slots = updateSlots(slots, {
          bars,
          index,
          interval: 5,
          range: 300,
          nowMs,
          dirty: { full: false, minT: at(sec), maxT: at(sec) },
        })
      }
      expect(slots).toEqual(buildSlots({ bars, index, interval: 5, range: 300, nowMs }))
    }
  })

  it('returns the same array reference on a no-op tick and falls back on snapshots, clock jumps, and config changes', () => {
    const bars = [bar(0, { close: 100 }), bar(5, { close: 105 })]
    const index = [{ t: at(0), value: 99 }, { t: at(5), value: 104 }]
    const initial = buildSlots({ bars, index, interval: 5, range: 300, nowMs: at(5) })

    // No shift and no dirty timestamps -> exact same reference.
    expect(updateSlots(initial, {
      bars, index, interval: 5, range: 300, nowMs: at(5), dirty: { full: false, minT: null, maxT: null },
    })).toBe(initial)

    // Reconnect snapshot (dirty.full = true) replacing an earlier bar.
    const reconnected = [bar(0, { close: 200 }), bar(2, { close: 150 }), bar(5, { close: 105 })]
    expect(updateSlots(initial, {
      bars: reconnected, index, interval: 5, range: 300, nowMs: at(5), dirty: { full: true, minT: null, maxT: null },
    })).toEqual(buildSlots({ bars: reconnected, index, interval: 5, range: 300, nowMs: at(5) }))

    // Backward clock jump falls back to buildSlots.
    expect(updateSlots(initial, {
      bars: [bar(0, { close: 100 })], index: [], interval: 5, range: 300, nowMs: at(0), dirty: { full: false, minT: null, maxT: null },
    })).toEqual(buildSlots({ bars: [bar(0, { close: 100 })], index: [], interval: 5, range: 300, nowMs: at(0) }))

    // Config switch with identical candle count (5s/300 = 60 candles -> 15s/900 = 60 candles) falls back to buildSlots.
    expect(updateSlots(initial, {
      bars, index, interval: 15, range: 900, nowMs: at(5), dirty: { full: false, minT: null, maxT: null },
    })).toEqual(buildSlots({ bars, index, interval: 15, range: 900, nowMs: at(5) }))
  })
})

describe('priceMoves', () => {
  const bars = [bar(0, { close: 88 }), bar(50, { close: 138 }), bar(60, { close: 100 })]
  it('compares the last close with exactly 10s, 30s and 60s before it', () => {
    expect(priceMoves(bars, { stale: false })).toEqual({ 10: -38, 30: null, 60: 12 })
  })
  it('is blank when stale or empty', () => {
    expect(priceMoves(bars, { stale: true })).toEqual({ 10: null, 30: null, 60: null })
    expect(priceMoves([], { stale: false })).toEqual({ 10: null, 30: null, 60: null })
  })
  it('matches exact offsets on long histories and handles gaps and short feeds', () => {
    const full = Array.from({ length: 120 }, (_, i) => bar(i, { close: 1000 + i * 2 }))
    expect(priceMoves(full, { stale: false })).toEqual({ 10: 20, 30: 60, 60: 120 })
    const gapped = full.filter((_, i) => i !== 109 && i !== 59)
    expect(priceMoves(gapped, { stale: false })).toEqual({ 10: null, 30: 60, 60: null })
    expect(priceMoves([bar(0, { close: 100 })], { stale: false })).toEqual({ 10: null, 30: null, 60: null })
  })
})

describe('freshness', () => {
  it.each([[0, 'live'], [2_999, 'live'], [3_000, 'amber'], [9_999, 'amber'], [10_000, 'stale'], [null, 'stale']])('%s ms is %s', (age, expected) => {
    expect(freshness(age)).toBe(expected)
  })
})

describe('contractBounds', () => {
  const held = (action) => ({ contract: { floor: 60600, ceiling: 62600 }, decision: { action } })
  const configured = { direction: 'up', stop: 59000, target: 61000 }

  it('prefers the held contract', () => {
    expect(contractBounds(held('HOLD'), configured)).toEqual({ floor: 60600, ceiling: 62600, label: 'your contract', note: null })
  })
  it('shows nothing until the held contract is known', () => {
    expect(contractBounds(undefined, configured)).toBeNull()
  })
  it('ignores a configured contract that has expired', () => {
    expect(contractBounds(null, { ...configured, expiry: T0 }, T0)).toBeNull()
    expect(contractBounds(null, { ...configured, expiry: T0 + 1 }, T0)).not.toBeNull()
  })
  it('honors a legacy ISO expiry on the configured contract', () => {
    expect(contractBounds(null, { ...configured, expiry: new Date(T0).toISOString() }, T0)).toBeNull()
    expect(contractBounds(null, { ...configured, expiry: new Date(T0 + 1).toISOString() }, T0)).not.toBeNull()
  })
  it('asks to check the app after a suspected knock-out', () => {
    expect(contractBounds(held('CHECK_APP'), configured)).toMatchObject({ floor: 60600, note: 'check the app' })
  })
  it('falls back to the configured Up contract when the holding expired or is absent', () => {
    const fallback = { floor: 59000, ceiling: 61000, label: 'configured contract', note: null }
    expect(contractBounds(held('EXPIRED'), configured)).toEqual(fallback)
    expect(contractBounds(null, configured)).toEqual(fallback)
  })
  it.each([
    [{ direction: 'down', stop: 59000, target: 61000 }],
    [{ direction: null, stop: 59000, target: 61000 }],
    [{ direction: 'up', stop: null, target: 61000 }],
    [{ direction: 'up', stop: 59000, target: null }],
    [null],
  ])('shows nothing for %o', (contract) => {
    expect(contractBounds(null, contract)).toBeNull()
  })
})
