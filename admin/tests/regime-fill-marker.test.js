import { describe, expect, it } from 'vitest'
import { deriveFillMarker } from '../src/utils/regimeFillMarker.mjs'

describe('deriveFillMarker', () => {
  it('returns empty string when status is absent', () => {
    expect(deriveFillMarker(null)).toBe('')
    expect(deriveFillMarker(undefined)).toBe('')
  })

  it('encodes position and fill tracking fields into a stable key', () => {
    const marker = deriveFillMarker({
      position: { cyclesCompleted: 2, cycleBuys: 5, realizedPnL: 123.45, realizedAssetPnL: 0.001 },
      lastFillId: 'fill-99',
      lastFillTime: 1700000000,
      fillCount: 7,
    })
    expect(marker).toBe('2:5:123.45:0.001:fill-99:1700000000:7')
  })

  it('stays unchanged when unrelated status fields change', () => {
    const initial = {
      position: { cyclesCompleted: 1, cycleBuys: 2, realizedPnL: 50 },
      market: { lastPrice: 60000, atr1m: 100 },
      regime: { mode: 'HARVEST' },
    }
    const updated = {
      position: { cyclesCompleted: 1, cycleBuys: 2, realizedPnL: 50 },
      market: { lastPrice: 62000, atr1m: 150 },
      regime: { mode: 'CAUTION' },
      health: { mode: 'ACTIVE' },
    }
    expect(deriveFillMarker(initial)).toBe(deriveFillMarker(updated))
  })
})

