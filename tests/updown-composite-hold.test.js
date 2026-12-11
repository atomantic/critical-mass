// @ts-check
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const { stepCompositeHold, normalizeHold, HOLD_TARGET_PCT, HOLD_MAX_MS } = require('../src/updown/composite-hold')
const { createSignalEngine } = require('../src/updown/signal-engine')
const { scorecardDirection } = require('../src/updown/scorecard')

const MIN = 60_000
const T0 = Date.UTC(2026, 5, 1)
const bar = (timestamp, close, high = close) => ({ timestamp, close, high })
const open = () => stepCompositeHold(null, { type: 'BUY', now: T0, bar: bar(T0 - MIN, 60_000) }).hold

describe('composite hold rule', () => {
  it('opens a hold at the newest 1m close when the composite publishes BUY', () => {
    const step = stepCompositeHold(null, { type: 'BUY', now: T0, bar: bar(T0 - MIN, 60_000) })
    assert.equal(step.type, 'BUY')
    assert.deepEqual(step.hold, { entryPrice: 60_000, targetPrice: 60_000 * (1 + HOLD_TARGET_PCT / 100), since: T0 })
    assert.equal(step.exit, null)
  })

  it('opens nothing on a non-BUY type or without a 1m bar', () => {
    assert.equal(stepCompositeHold(null, { type: 'NEUTRAL', now: T0, bar: bar(T0 - MIN, 60_000) }).hold, null)
    assert.equal(stepCompositeHold(null, { type: 'BUY', now: T0, bar: undefined }).hold, null)
  })

  it('keeps BUY published when the score fades to NEUTRAL', () => {
    const hold = open()
    const step = stepCompositeHold(hold, { type: 'NEUTRAL', now: T0 + 5 * MIN, bar: bar(T0 + 4 * MIN, 59_900) })
    assert.equal(step.type, 'BUY')
    assert.equal(step.holding, true)
    assert.deepEqual(step.hold, hold)
  })

  it('closes with NEUTRAL when a bar after the entry reaches the target', () => {
    const hold = open()
    const step = stepCompositeHold(hold, { type: 'BUY', now: T0 + 3 * MIN, bar: bar(T0 + 2 * MIN, 60_250, 60_300) })
    assert.deepEqual({ type: step.type, hold: step.hold, exit: step.exit }, { type: 'NEUTRAL', hold: null, exit: 'target' })
  })

  it('ignores a target-high on the bar that closed before the entry', () => {
    const hold = open()
    const step = stepCompositeHold(hold, { type: 'NEUTRAL', now: T0 + 5_000, bar: bar(T0 - MIN, 60_000, 60_400) })
    assert.equal(step.exit, null)
    assert.equal(step.type, 'BUY')
  })

  it('passes a SELL through and ends the hold', () => {
    for (const type of ['SELL', 'STRONG_SELL']) {
      const step = stepCompositeHold(open(), { type, now: T0 + 5 * MIN, bar: bar(T0 + 4 * MIN, 59_000) })
      assert.deepEqual({ type: step.type, hold: step.hold, exit: step.exit }, { type, hold: null, exit: 'sell' })
    }
  })

  it('closes at the time limit, not before', () => {
    const hold = open()
    const before = stepCompositeHold(hold, { type: 'NEUTRAL', now: T0 + HOLD_MAX_MS - 1, bar: bar(T0 + MIN, 59_000) })
    assert.equal(before.exit, null)
    const at = stepCompositeHold(hold, { type: 'NEUTRAL', now: T0 + HOLD_MAX_MS, bar: bar(T0 + MIN, 59_000) })
    assert.deepEqual({ type: at.type, hold: at.hold, exit: at.exit }, { type: 'NEUTRAL', hold: null, exit: 'time' })
  })

  it('leaves NO_TRADE_ZONE as published while holding', () => {
    const hold = open()
    const step = stepCompositeHold(hold, { type: 'NO_TRADE_ZONE', now: T0 + 5 * MIN, bar: bar(T0 + 4 * MIN, 59_900) })
    assert.equal(step.type, 'NO_TRADE_ZONE')
    assert.equal(step.holding, false)
    assert.deepEqual(step.hold, hold)
  })

  it('rejects a malformed saved hold', () => {
    assert.equal(normalizeHold(null), null)
    assert.equal(normalizeHold({ entryPrice: 60_000, targetPrice: 59_000, since: T0 }), null)
    assert.equal(normalizeHold({ entryPrice: 'x', targetPrice: 60_300, since: T0 }), null)
    assert.deepEqual(normalizeHold({ entryPrice: 60_000, targetPrice: 60_300, since: T0, extra: 1 }), { entryPrice: 60_000, targetPrice: 60_300, since: T0 })
  })
})

describe('composite hold in the signal engine', () => {
  /** Flat 1m history: the composite prints NEUTRAL, so only the hold can publish BUY. */
  const flatEngine = (extraBars = []) => {
    const candles = Array.from({ length: 120 }, (_, i) => ({ timestamp: T0 - (120 - i) * MIN, open: 60_000, high: 60_001, low: 59_999, close: 60_000, volume: 1 }))
    candles.push(...extraBars)
    let now = T0
    const engine = createSignalEngine({ getCandles: tf => (tf === '1m' ? candles : []) }, { now: () => now })
    return { engine, candles, setNow: (t) => { now = t } }
  }

  it('saves and restores the hold with the stability state, and clears it on reset', () => {
    const { engine } = flatEngine()
    const hold = { entryPrice: 60_000, targetPrice: 60_300, since: T0 - 10 * MIN }
    engine.setStabilityState({ publishedType: 'BUY', publishedAt: T0 - 10 * MIN, hold })
    assert.deepEqual(engine.getStabilityState().hold, hold)
    engine.setStabilityState({})
    assert.equal(engine.getStabilityState().hold, null)
  })

  it('publishes BUY from a restored hold while the composite is NEUTRAL, then closes at the target', () => {
    const { engine, candles, setNow } = flatEngine()
    engine.setStabilityState({ publishedType: 'BUY', publishedAt: T0 - 10 * MIN, hold: { entryPrice: 60_000, targetPrice: 60_300, since: T0 - 10 * MIN } })
    const holding = engine.computeSignals()
    assert.equal(holding.type, 'BUY')
    assert.equal(holding.source, 'composite-hold')
    assert.equal(holding.compositeHold?.targetPrice, 60_300)

    candles.push({ timestamp: T0, open: 60_000, high: 60_320, low: 60_000, close: 60_310, volume: 1 })
    setNow(T0 + MIN)
    const closed = engine.computeSignals()
    assert.equal(closed.type, 'NEUTRAL')
    assert.equal(closed.holdExit, 'target')
    assert.equal(closed.compositeHold, null)
    assert.equal(engine.getStabilityState().publishedType, 'NEUTRAL')
  })
})

describe('scorecard direction while holding', () => {
  it('does not journal a held long with a faded score as an UP call', () => {
    assert.equal(scorecardDirection({ type: 'BUY', score: 3, source: 'composite-hold', trendGate: { open: true } }), 'neutral')
    assert.equal(scorecardDirection({ type: 'BUY', score: -20, source: 'composite-hold', trendGate: { open: true } }), 'down')
    assert.equal(scorecardDirection({ type: 'BUY', score: 20, source: 'composite', trendGate: { open: true } }), 'up')
  })
})
