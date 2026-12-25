import { describe, expect, it } from 'vitest'
import { deriveEntryBlock } from '../src/utils/deriveEntryBlock.mjs'

const NOW = 1_000_000
const healthy = {
  lifecycle: { lifecycle: 'active' },
  risk: { isDrawdownPaused: false },
  pause: { spreadPaused: false, spreadPausedUntil: 0 },
  position: { cycleBuys: 1 },
  placementIntents: [{ needsAttention: false }],
  health: { mode: 'ACTIVE' },
  regime: { mode: 'HARVEST' },
  entryMode: 'reactive',
  entryGate: { insufficientFundsUntil: null, macroPaused: false, scalingDisabled: false },
  config: { maxCycleBuys: 10, trendScale: 0 },
}
const derive = patch => deriveEntryBlock({ ...healthy, ...patch }, undefined, NOW)
const spread = { pause: { spreadPaused: true, spreadPausedUntil: NOW + 4200 } }

describe('deriveEntryBlock', () => {
  it('returns null when nothing blocks', () => {
    expect(derive({})).toBeNull()
    expect(deriveEntryBlock(undefined)).toBeNull()
  })

  it.each([
    [{ lifecycle: { lifecycle: 'draining' } }, 'fund draining'],
    [{ lifecycle: { lifecycle: 'closed' } }, 'fund closed'],
    [{ risk: { isDrawdownPaused: true } }, 'drawdown pause'],
    [spread, 'spread pause (5s)'],
    [{ position: { cycleBuys: 10 } }, 'cycle buy limit'],
    [{ entryGate: { assetCapReached: true } }, 'asset cap'],
    [{ entryGate: { capitalCapReached: true } }, 'capital cap'],
    [{ entryGate: { dailyBuy: { reached: true } } }, 'daily buy limit'],
    [{ entryMode: 'ladder', entryGate: { dailyBuy: { reached: true } } }, null],
    [{ entryGate: { dailyBuy: { reached: false } } }, null],
    [{ entryGate: { capitalCapReached: true, dailyBuy: { reached: true } } }, 'capital cap'],
    [{ placementIntents: [{ needsAttention: true }] },'unresolved order placement'],
    [{ health: { mode: 'SAFE' } }, 'Safe mode'],
    [{ health: { mode: 'AUTH_DENIED' } }, 'API access denied'],
    [{ health: { mode: 'ENGINE_DOWN' } }, 'Engine offline'],
    [{ regime: { mode: 'TREND' } }, 'Trend regime'],
    [{ entryGate: { insufficientFundsUntil: NOW + 30000 } }, 'insufficient funds (30s)'],
    [{ entryGate: { rejectedUntil: NOW + 30000 } }, 'order rejected (30s)'],
    [{ entryGate: { macroPaused: true } }, 'macro pause'],
    [{ entryGate: { scalingDisabled: true } }, 'flash move pause'],
    [{ entryMode: 'ladder', entryGate: { ladderHistoryPending: true } }, 'waiting for price history'],
    [{ entryGate: { spacingHold: { reason: 'gap', nearPrice: 0.03312 } } }, 'too close to a position at $0.03312'],
    [{ entryGate: { spacingHold: { reason: 'unsold_wait', until: NOW + 5_400_000 } } }, 'last buy not sold (1h 30m)'],
    [{ entryMode: 'ladder', entryGate: { spacingHold: { reason: 'gap', nearPrice: 1 } } }, null],
  ])('reports %o as %s', (patch, reason) => {
    expect(derive(patch)).toBe(reason)
  })

  it('returns the first reason when several apply', () => {
    expect(derive({ entryGate: { dailyBuy: { reached: true }, macroPaused: true } })).toBe('daily buy limit')
    expect(derive({ risk: { isDrawdownPaused: true }, health: { mode: 'SAFE' } })).toBe('drawdown pause')
  })

  it('reports only a stuck placement for a stopped engine', () => {
    const stopped = { isRunning: false, risk: { isDrawdownPaused: true } }
    expect(derive(stopped)).toBeNull()
    expect(derive({ ...stopped, placementIntents: [{ needsAttention: true }] })).toBe('unresolved order placement')
  })

  it('ignores missing ladder price history for single orders', () => {
    expect(derive({ entryGate: { ladderHistoryPending: true } })).toBeNull()
  })

  it('ignores single-order pauses for a ladder, an expired spread pause and scaled TREND', () => {
    expect(derive({ ...spread, entryMode: 'ladder', entryGate: { scalingDisabled: true } })).toBeNull()
    expect(derive({ pause: { spreadPaused: true, spreadPausedUntil: NOW - 1 } })).toBeNull()
    expect(deriveEntryBlock({ ...healthy, regime: { mode: 'TREND' } }, { trendScale: 0.25 }, NOW)).toBeNull()  })
})
