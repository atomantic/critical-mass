// @vitest-environment node
import { describe, it, expect } from 'vitest'
import {
  buildOffsets,
  findIndexAtOffset,
  measureElementHeight,
  pruneHeightsCache,
} from '../src/utils/virtualListLayout.mjs'

describe('buildOffsets', () => {
  it('returns a single zero offset for an empty list', () => {
    const offsets = buildOffsets([], (item) => item.id, new Map(), 24, 2)
    expect(offsets).toBeInstanceOf(Float64Array)
    expect(Array.from(offsets)).toEqual([0])
  })

  it('omits trailing gap for a single item', () => {
    const offsets = buildOffsets([{ id: 1 }], (item) => item.id, new Map([[1, 40]]), 24, 12)
    expect(Array.from(offsets)).toEqual([0, 40])
  })

  it('accumulates measured and estimated heights with inter-item gaps', () => {
    const items = [{ id: 10 }, { id: 20 }, { id: 30 }]
    const heights = new Map([[10, 50], [30, 80]])
    const offsets = buildOffsets(items, (item) => item.id, heights, 24, 4)
    // item 0: 0..50 (+4 gap = 54)
    // item 1: 54..78 (+4 gap = 82)
    // item 2: 82..162 (no trailing gap)
    expect(Array.from(offsets)).toEqual([0, 54, 82, 162])
  })

  it('preserves key types without forcing string conversion and passes item index to getKey', () => {
    const items = [{ id: 1 }, { id: 2 }]
    const numericMap = new Map([[1, 100]])
    const stringMap = new Map([['1', 200]])

    const numericOffsets = buildOffsets(items, (item) => item.id, numericMap, 30, 0)
    expect(Array.from(numericOffsets)).toEqual([0, 100, 130])

    const stringOffsets = buildOffsets(items, (item) => String(item.id), stringMap, 30, 0)
    expect(Array.from(stringOffsets)).toEqual([0, 200, 230])

    const indexedMap = new Map([['idx-1', 75]])
    const indexedOffsets = buildOffsets(items, (_item, i) => `idx-${i}`, indexedMap, 25, 5)
    expect(Array.from(indexedOffsets)).toEqual([0, 30, 105])
  })
})

describe('findIndexAtOffset', () => {
  const offsets = new Float64Array([0, 54, 82, 162])

  it('returns 0 for empty lists and non-positive offsets', () => {
    expect(findIndexAtOffset(new Float64Array([0]), 0, 50)).toBe(0)
    expect(findIndexAtOffset(offsets, 3, -10)).toBe(0)
    expect(findIndexAtOffset(offsets, 3, 0)).toBe(0)
  })

  it('returns the last index for offsets at or beyond total height', () => {
    expect(findIndexAtOffset(offsets, 3, 162)).toBe(2)
    expect(findIndexAtOffset(offsets, 3, 500)).toBe(2)
  })

  it('resolves exact boundary and interior offsets accurately', () => {
    expect(findIndexAtOffset(offsets, 3, 53.9)).toBe(0)
    expect(findIndexAtOffset(offsets, 3, 54)).toBe(1)
    expect(findIndexAtOffset(offsets, 3, 81.9)).toBe(1)
    expect(findIndexAtOffset(offsets, 3, 82)).toBe(2)
    expect(findIndexAtOffset(offsets, 3, 161.9)).toBe(2)
  })
})

describe('measureElementHeight', () => {
  it('returns 0 for nullish elements', () => {
    expect(measureElementHeight(null)).toBe(0)
    expect(measureElementHeight(undefined)).toBe(0)
  })

  it('prefers positive getBoundingClientRect().height over offsetHeight', () => {
    const el = {
      getBoundingClientRect: () => ({ height: 42.5 }),
      offsetHeight: 30,
    }
    expect(measureElementHeight(el)).toBe(42.5)
  })

  it('falls back to offsetHeight when getBoundingClientRect().height is 0', () => {
    const el = {
      getBoundingClientRect: () => ({ height: 0 }),
      offsetHeight: 36,
    }
    expect(measureElementHeight(el)).toBe(36)
  })

  it('returns 0 when both getBoundingClientRect().height and offsetHeight are 0', () => {
    const el = {
      getBoundingClientRect: () => ({ height: 0 }),
      offsetHeight: 0,
    }
    expect(measureElementHeight(el)).toBe(0)
  })
})

describe('pruneHeightsCache', () => {
  it('clears the cache when items becomes empty and is a no-op when cache is already empty', () => {
    const emptyMap = new Map()
    pruneHeightsCache(emptyMap, [{ id: 1 }], (item) => item.id)
    expect(emptyMap.size).toBe(0)

    const map = new Map([[1, 24], [2, 48]])
    pruneHeightsCache(map, [], (item) => item.id)
    expect(map.size).toBe(0)
  })

  it('uses the monotonic numeric-ID fast path when monotonicNumericIds is true', () => {
    const map = new Map([
      [1, 24],
      [2, 36],
      [3, 48],
      [4, 24],
      ['custom-key', 50],
    ])
    const items = [{ id: 3 }, { id: 4 }]
    pruneHeightsCache(map, items, (item) => item.id, { monotonicNumericIds: true })
    expect(Array.from(map.keys())).toEqual([3, 4, 'custom-key'])
  })

  it('falls back to threshold pruning when monotonicNumericIds is true but keys are non-numeric', () => {
    const items = [{ id: 'a' }, { id: 'b' }]
    const map = new Map([['a', 24], ['b', 24]])
    for (let i = 0; i < 65; i += 1) {
      map.set(`stale-${i}`, 24)
    }
    pruneHeightsCache(map, items, (item) => item.id, { monotonicNumericIds: true })
    expect(Array.from(map.keys())).toEqual(['a', 'b'])
  })

  it('prunes inactive keys only when cache size exceeds items.length + 64 by default', () => {
    const items = [{ id: 'k-0' }, { id: 'k-1' }]
    const map = new Map([['k-0', 100], ['k-1', 120]])
    for (let i = 0; i < 64; i += 1) {
      map.set(`old-${i}`, 90)
    }
    // Exactly items.length + 64 -> should not prune yet
    pruneHeightsCache(map, items, (item) => item.id)
    expect(map.size).toBe(66)

    // Exceeds items.length + 64 -> prunes all inactive keys
    map.set('old-64', 90)
    pruneHeightsCache(map, items, (item) => item.id)
    expect(Array.from(map.keys())).toEqual(['k-0', 'k-1'])
  })
})
