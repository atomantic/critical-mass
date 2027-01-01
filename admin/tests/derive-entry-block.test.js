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
  config: { maxCycleBuys: 10 },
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
    [{ regime: { mode: 'TREND' }, entryGate: { sizeIsZero: true } }, 'Trend regime'],
    [{ regime: { mode: 'CAUTION' }, entryGate: { sizeIsZero: true } }, 'Caution regime'],
    [{ regime: { mode: 'HARVEST' }, entryGate: { sizeIsZero: true } }, 'Harvest regime'],
    [{ entryMode: 'ladder', regime: { mode: 'TREND' }, entryGate: { sizeIsZero: true } }, 'Trend regime'],
    [{ entryGate: { insufficientFundsUntil: NOW + 30000 } }, 'insufficient funds (30s)'],
    [{ entryGate: { rejectedUntil: NOW + 30000 } }, 'order rejected (30s)'],
    [{ entryMode: 'ladder', entryGate: { insufficientFunds: true } }, 'insufficient funds'],
    [{ entryMode: 'ladder', entryGate: { capitalCapReached: true, insufficientFunds: true } }, 'capital cap'],
    [{ entryMode: 'ladder', entryGate: { insufficientFunds: false } }, null],
    [{ entryGate: { macroPaused: true } }, 'macro pause'],
    [{ entryGate: { scalingDisabled: true } }, 'flash move pause'],
    [{ entryMode: 'ladder', entryGate: { ladderHistoryPending: true } }, 'waiting for price history'],
    [{ entryMode: 'ladder', entryGate: { ladderHold: { reason: 'asset_cap', until: NOW + 1 } } }, 'asset cap'],
    [{ entryMode: 'ladder', entryGate: { ladderHold: { reason: 'open_orders_limit', until: NOW + 1 } } }, 'open order limit'],
    [{ entryMode: 'ladder', entryGate: { ladderHold: { reason: 'empty_ladder', until: NOW + 1 } } }, 'no ladder rungs above the floor'],
    [{ entryMode: 'ladder', entryGate: { ladderHold: { reason: 'asset_cap', until: NOW } } }, null],
    [{ entryGate: { ladderHold: { reason: 'asset_cap', until: NOW + 1 } } }, null],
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

  it.each([
    [spread, {}, 'spread pause (5s)'],
    [{}, { dailyBuy: { reached: true } }, 'daily buy limit'],
    [{}, { scalingDisabled: true }, 'flash move pause'],
    [{}, { spacingHold: { reason: 'gap', nearPrice: 100 } }, 'too close to a position at $100.00'],
    [{}, { spacingHold: { reason: 'unsold_wait', until: NOW + 5_400_000 } }, 'last buy not sold (1h 30m)'],
  ])('reports %o %o for a ladder only while it buys single orders', (patch, gate, reason) => {
    const ladder = singleOrders => derive({ ...patch, entryMode: 'ladder', entryGate: { ...gate, singleOrders } })
    expect(ladder(true)).toBe(reason)
    expect(ladder(false)).toBeNull()
    // An engine that has not restarted sends no singleOrders.
    expect(ladder(undefined)).toBeNull()
  })

  it.each([true, false])('waits for ladder price history with singleOrders %s', singleOrders => {
    expect(derive({ entryMode: 'ladder', entryGate: { singleOrders, ladderHistoryPending: true } }))
      .toBe('waiting for price history')
  })

  it('ignores single-order pauses for a ladder and an expired spread pause', () => {
    expect(derive({ ...spread, entryMode: 'ladder', entryGate: { scalingDisabled: true } })).toBeNull()
    expect(derive({ pause: { spreadPaused: true, spreadPausedUntil: NOW - 1 } })).toBeNull()
  })
})
