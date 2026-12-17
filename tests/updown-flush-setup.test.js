// @ts-check
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const {
  FLUSH_SETUP_PARAMS,
  createFlushSetupState,
  stepFlushSetup,
  createFlushSetupTracker,
  replayFlushSetup,
} = require('../src/updown/flush-setup')
const { createSignalEngine } = require('../src/updown/signal-engine')
const { createScorecard } = require('../src/updown/scorecard')
const { drainPendingWrites } = require('../src/storage/pending-writes')

const MIN = 60_000
const DAY = 86_400_000
const D0 = Date.UTC(2026, 0, 5)

/**
 * 1m series: a flat prior day closing at 100k, then (starting at `flushAt`
 * minutes after D0) a 20-minute slide to `floor`, a bounce, and a drift to
 * `finalPrice`.
 */
const buildSeries = ({ flushAt = 25 * 60, floor = 98_500, finalPrice = 99_900, total = 28 * 60 } = {}) => {
  const out = []
  let prev = 100_000
  for (let m = 0; m < total; m++) {
    let close
    if (m < flushAt) close = 100_000 + (m % 2 ? 5 : -5)
    else if (m < flushAt + 20) close = 100_000 - ((100_000 - floor) * (m - flushAt + 1)) / 20
    else close = Math.min(finalPrice, floor + (m - flushAt - 19) * 60)
    const open = prev
    out.push({ timestamp: D0 + m * MIN, open, high: Math.max(open, close) + 2, low: Math.min(open, close) - 2, close, volume: 1 })
    prev = close
  }
  return out
}

const aggregate = (candles, interval) => {
  const buckets = new Map()
  for (const c of candles) {
    const ts = Math.floor(c.timestamp / interval) * interval
    const b = buckets.get(ts)
    if (!b) buckets.set(ts, { ...c, timestamp: ts })
    else {
      b.high = Math.max(b.high, c.high)
      b.low = Math.min(b.low, c.low)
      b.close = c.close
    }
  }
  return [...buckets.values()]
}

/** Aggregator view as the live cache would expose it at `now` (completed candles only). */
const liveView = (series, now) => {
  const done = series.filter(c => c.timestamp + MIN <= now)
  const completed = (interval) => aggregate(done, interval).filter(c => c.timestamp + interval <= now)
  const view = {
    '1m': done.slice(-180),
    '15m': completed(15 * MIN).slice(-180),
    '1d': completed(DAY),
  }
  return { getCandles: (tf) => view[tf] || [] }
}

const bar = (over = {}) => ({
  timestamp: D0 + DAY + 60 * MIN, high: 98_600, low: 98_500, close: 98_550,
  priorLow: 99_990, windowHigh: 100_010, dailyRefClose: 100_000, rsi: 20, ...over,
})

describe('flush-reversal setup state machine', () => {
  it('arms only on a fresh 24h low that is deep, below the prior daily close and oversold', () => {
    const idle = createFlushSetupState()
    assert.equal(stepFlushSetup(idle, bar()).event, 'armed')
    // Each condition alone blocks arming.
    for (const over of [
      { priorLow: 98_400 }, // not a fresh 24h low
      { windowHigh: 99_000 }, // only a ~0.5% drop
      { dailyRefClose: 98_600 }, // day is not red enough
      { rsi: 50 }, // not oversold
    ]) {
      assert.equal(stepFlushSetup(idle, bar(over)).event, null, JSON.stringify(over))
    }
  })

  it('fails closed while any feature is unavailable', () => {
    for (const key of ['priorLow', 'windowHigh', 'dailyRefClose', 'rsi']) {
      const { state, event } = stepFlushSetup(createFlushSetupState(), bar({ [key]: null }))
      assert.equal(event, null, key)
      assert.equal(state.phase, 'idle', key)
    }
  })

  it('enters on the bounce off the trailing low, then exits at target, stop or timeout', () => {
    const armed = stepFlushSetup(createFlushSetupState(), bar()).state
    // A deeper low while armed trails the flush low down; no bounce yet.
    const deeper = stepFlushSetup(armed, bar({ timestamp: armed.armedAt + MIN, low: 98_400, close: 98_420, rsi: 40, priorLow: 98_400 }))
    assert.equal(deeper.state.flushLow, 98_400)
    assert.equal(deeper.event, null)
    const entered = stepFlushSetup(deeper.state, bar({ timestamp: armed.armedAt + 2 * MIN, low: 98_450, close: 98_600, rsi: 45, priorLow: 98_400 }))
    assert.equal(entered.event, 'entered')
    assert.equal(entered.state.entryPrice, 98_600)
    assert.equal(entered.state.targetPrice, 99_586)
    assert.equal(entered.state.stopPrice, 97_614)

    const at = (m, over) => stepFlushSetup(entered.state, bar({ timestamp: entered.state.enteredAt + m * MIN, ...over }))
    assert.equal(at(5, { high: 99_600, low: 98_700 }).state.lastExit.reason, 'target')
    // A bar spanning both levels is scored as the stop (adverse side first).
    assert.equal(at(5, { high: 99_600, low: 97_600 }).state.lastExit.reason, 'stop')
    const timedOut = at(FLUSH_SETUP_PARAMS.maxHoldMin - 1, { high: 98_700, low: 98_500, close: 98_650 })
    assert.equal(timedOut.state.lastExit.reason, 'timeout')
    assert.equal(timedOut.state.phase, 'idle')
  })

  it('drops an unconfirmed arm after the arm window and honours the entry cooldown', () => {
    const armed = stepFlushSetup(createFlushSetupState(), bar()).state
    const stale = stepFlushSetup(armed, bar({ timestamp: armed.armedAt + (FLUSH_SETUP_PARAMS.armWindowMin + 1) * MIN, close: 99_000, rsi: 50 }))
    assert.equal(stale.state.phase, 'idle')

    const recent = { ...armed, lastEntryAt: armed.armedAt }
    const blocked = stepFlushSetup(recent, bar({ timestamp: armed.armedAt + MIN, close: 99_000, rsi: 50 }))
    assert.equal(blocked.event, null)
    assert.equal(blocked.state.phase, 'armed')
  })
})

describe('flush-reversal replay costs', () => {
  it('reports gross and net of the fee and slippage on both sides', () => {
    const series = buildSeries()
    const free = replayFlushSetup(series).summary
    assert.equal(free.avgCostPct, 0)
    assert.equal(free.netAvgPnlPct, free.avgPnlPct)

    const { entries, summary } = replayFlushSetup(series, FLUSH_SETUP_PARAMS, { feePerContract: 0.5, slippageBps: 2 })
    const [{ entryPrice, exit }] = entries
    // $0.50 a side on 0.01 BTC, plus 2 bps of each fill price, over the entry notional.
    const cost = Math.round(((1 + 0.01 * (entryPrice + exit.price) * 0.0002) / (0.01 * entryPrice)) * 100 * 1000) / 1000
    assert.equal(summary.avgPnlPct, free.avgPnlPct)
    assert.equal(summary.avgCostPct, cost)
    assert.equal(summary.netAvgPnlPct, Math.round((summary.avgPnlPct - cost) * 1000) / 1000)
  })
})

describe('flush-reversal live tracker', () => {
  it('matches the offline replay entry and exit minute for minute', () => {
    const series = buildSeries()
    const replay = replayFlushSetup(series)
    assert.equal(replay.entries.length, 1)
    assert.equal(replay.entries[0].exit.reason, 'target')

    const tracker = createFlushSetupTracker()
    const events = []
    // Start early enough that the tracker sees the whole flush in its 3h buffer.
    for (let now = D0 + 25 * 60 * MIN - 90 * MIN; now <= series.at(-1).timestamp + MIN; now += MIN) {
      const { state, events: ev } = tracker.update(liveView(series, now))
      for (const e of ev) events.push({ e, state: { ...state } })
    }
    const entered = events.find(x => x.e === 'entered').state
    const exited = events.find(x => x.e === 'exited').state
    assert.equal(entered.enteredAt, replay.entries[0].enteredAt)
    assert.equal(entered.entryPrice, replay.entries[0].entryPrice)
    assert.deepEqual(exited.lastExit, replay.entries[0].exit)
  })

  it('does not open a live trade from a flush already in the seeded history on cold start (#2525)', () => {
    const series = buildSeries()
    const { enteredAt, exit } = replayFlushSetup(series).entries[0]
    const bootAt = enteredAt + 10 * MIN
    assert.ok(bootAt < exit.at, 'the replayed trade would still be open at boot')

    const tracker = createFlushSetupTracker()
    const boot = tracker.update(liveView(series, bootAt))
    assert.equal(boot.state.phase, 'idle', 'an hours-old entry price is not a live BUY')
    assert.equal(boot.state.entryPrice, null)
    assert.deepEqual(boot.events.filter(e => e === 'entered'), [])
    assert.equal(boot.state.lastEntryAt, enteredAt, 'the missed entry still starts its cooldown')
    for (let now = bootAt + MIN; now <= exit.at; now += MIN) {
      const { state, events } = tracker.update(liveView(series, now))
      assert.notEqual(state.phase, 'active')
      assert.deepEqual(events.filter(e => e === 'entered' || e === 'exited'), [])
    }

    // A source switch resets through setState and replays again under the same rule.
    tracker.setState({})
    assert.equal(tracker.update(liveView(series, bootAt)).state.phase, 'idle')
  })

  it('enters on cold start when the newest seeded bar is the bounce', () => {
    const series = buildSeries()
    const { enteredAt, entryPrice } = replayFlushSetup(series).entries[0]
    const { state, events } = createFlushSetupTracker().update(liveView(series, enteredAt))
    assert.equal(state.phase, 'active')
    assert.equal(state.entryPrice, entryPrice)
    assert.ok(events.includes('entered'))
  })

  it('still closes a restored live trade whose exit printed during the downtime', () => {
    const series = buildSeries()
    const { enteredAt, exit } = replayFlushSetup(series).entries[0]
    const live = createFlushSetupTracker()
    live.update(liveView(series, enteredAt - 90 * MIN))
    for (let now = enteredAt - 89 * MIN; now <= enteredAt; now += MIN) live.update(liveView(series, now))
    assert.equal(live.getState().phase, 'active')

    const restored = createFlushSetupTracker()
    restored.setState(live.getState())
    const { state, events } = restored.update(liveView(series, exit.at + 10 * MIN))
    assert.equal(state.phase, 'idle')
    assert.deepEqual(state.lastExit, exit)
    assert.ok(events.includes('exited'), 'the exit of a trade carried across the restart is live news')
  })

  it('never arms on a green day even when the 1m chart flushes', () => {
    // Prior day closes at 100k; today gaps up to 103k and flushes 1.5% to ~101.5k.
    const series = buildSeries().map(c => c.timestamp >= D0 + DAY
      ? { ...c, open: c.open + 3_000, high: c.high + 3_000, low: c.low + 3_000, close: c.close + 3_000 }
      : c)
    assert.equal(replayFlushSetup(series).entries.length, 0)
  })

  it('resolves dailyRefClose accurately during replays crossing 00:00 UTC (#2818)', () => {
    // Flush starts at 23:39 UTC on Day 1 (minute 2*1440 - 21) so it arms just before
    // 00:00 UTC on Day 2 (using Day 0's close as dailyRefClose) and bounces after 00:00 UTC
    // on Day 2 (when c1d already has Day 1's completed candle at the tail).
    const series = buildSeries({ flushAt: 2 * 1440 - 21, total: 2 * 1440 + 60 })
    const replay = replayFlushSetup(series)
    assert.equal(replay.entries.length, 1)
    const { enteredAt, entryPrice } = replay.entries[0]
    assert.ok(enteredAt > D0 + 2 * DAY, `expected entry after UTC midnight, got ${new Date(enteredAt).toISOString()}`)

    // Cold-start replay at enteredAt: c1m spans ~21:00 UTC Day 1 .. 00:xx UTC Day 2,
    // while c1d ends with Day 1 (D0 + DAY). Pre-midnight bars must resolve Day 0 (D0).
    const view = liveView(series, enteredAt)
    assert.equal(view.getCandles('1d').at(-1).timestamp, D0 + DAY, 'c1d tail is already Day 1')
    const { state, events } = createFlushSetupTracker().update(view)
    assert.equal(state.phase, 'active')
    assert.equal(state.enteredAt, enteredAt)
    assert.equal(state.entryPrice, entryPrice)
    assert.ok(events.includes('entered'))
  })
})

describe('signal engine publishes the flush setup', () => {
  it('scores a published flush BUY as an UP prediction while its composite gate is closed', async () => {
    const series = buildSeries()
    const { enteredAt } = replayFlushSetup(series).entries[0]
    let now = D0 + 25 * 60 * MIN - 90 * MIN
    const view = { getCandles: tf => liveView(series, now).getCandles(tf) }
    const engine = createSignalEngine(view, { now: () => now })
    let atEntry
    for (; now <= enteredAt; now += MIN) atEntry = engine.computeSignals(null, null)
    assert.equal(atEntry.type, 'BUY')
    assert.equal(atEntry.source, 'flush-setup')
    assert.equal(atEntry.trendGate.open, false)

    const records = []
    const scorecard = createScorecard({
      io: { to: () => ({ emit() {} }) },
      lastPriceFn: () => atEntry.flushSetup.entryPrice,
      journalWriter: async record => records.push(record),
    })
    scorecard.recordPrediction(atEntry, 'signal_change')
    await drainPendingWrites(1000)
    assert.equal(scorecard.getMetrics().totalPredictions, 1)
    assert.equal(scorecard.getMetrics().totalSkipped, 0)
    assert.equal(records[0].compositeDirection, 'up')
  })

  it('prints BUY for an active setup the composite would not, then closes on its exit', () => {
    const series = buildSeries()
    const { enteredAt, exit } = replayFlushSetup(series).entries[0]
    let now = D0 + 25 * 60 * MIN - 90 * MIN
    const view = { getCandles: (tf) => liveView(series, now).getCandles(tf) }
    const engine = createSignalEngine(view, { now: () => now })
    const types = new Map()
    for (; now <= exit.at; now += MIN) {
      const result = engine.computeSignals(null, null)
      types.set(now, result)
    }
    const atEntry = types.get(enteredAt)
    assert.equal(atEntry.type, 'BUY')
    assert.equal(atEntry.source, 'flush-setup')
    // The composite gate is closed (no 15m/1h tape to speak of) — the setup is what opened it.
    assert.equal(atEntry.trendGate.open, false)
    const atExit = types.get(exit.at)
    assert.equal(atExit.type, 'NEUTRAL')
    assert.equal(atExit.flushSetup.lastExit.reason, 'target')
    assert.deepEqual(engine.getFlushSetupState().lastExit, exit)
  })

  it('does not open a setup BUY inside a live contract no-trade zone', () => {
    const series = buildSeries()
    const { enteredAt } = replayFlushSetup(series).entries[0]
    let now = D0 + 25 * 60 * MIN - 90 * MIN
    const view = { getCandles: (tf) => liveView(series, now).getCandles(tf) }
    const engine = createSignalEngine(view, { now: () => now })
    let atEntry
    for (; now <= enteredAt; now += MIN) atEntry = engine.computeSignals(enteredAt + 60 * MIN, null)
    assert.equal(atEntry.type, 'NO_TRADE_ZONE')
    assert.equal(atEntry.flushSetup.phase, 'idle', 'a hidden entry does not wait for the zone to end')
    assert.equal(atEntry.flushSetup.lastEntryAt, enteredAt, 'its cooldown still applies')
  })

  // A rising tape that never reaches the setup's target or stop.
  const drift = (heldAt) => {
    const T0 = Date.UTC(2026, 11, 12)
    const expiry = T0 + 5 * 60 * MIN
    const bar = (timestamp, close) => ({ timestamp, open: close, high: close + 1, low: close - 1, close, volume: 1 })
    const candles = Array.from({ length: 240 }, (_, i) => bar(T0 - (240 - i) * MIN, 60_000))
    let now = T0
    const engine = createSignalEngine({ getCandles: tf => (tf === '1m' ? candles.slice(-200) : []) }, { now: () => now })
    return { T0, expiry, engine, run: () => {
      const results = []
      for (; now <= expiry + 2 * MIN; now += MIN) {
        results.push(engine.computeSignals(expiry, heldAt(now, expiry) ? { direction: 'up' } : null))
        candles.push(bar(now, 60_000 + (now - T0) / MIN))
      }
      return results
    } }
  }

  for (const [name, heldAt] of /** @type {const} */ ([
    ['nothing is held', () => false],
    ['an unrelated long is held throughout', () => true],
  ])) {
    it(`never publishes a dip entered inside the no-trade zone once the contract expires, when ${name} (#3176)`, () => {
      const { T0, engine, run } = drift(heldAt)
      engine.setFlushSetupState({ phase: 'armed', lastBarTs: T0 - 2 * MIN, armedAt: T0 - 2 * MIN, flushLow: 59_700 })
      const results = run()
      assert.equal(results[0].flushSetup.lastEntryAt, T0)
      assert.equal(results.at(-1)?.contractExpired, true)
      assert.deepEqual(results.filter(r => r.type === 'BUY'), [])
    })
  }

  it('keeps a setup active through the zone while its own long is held, and drops it once that long closes (#3176)', () => {
    for (const closesInZone of [false, true]) {
      const { T0, engine, run } = drift((now, expiry) => !closesInZone || now < expiry - 60 * MIN)
      const enteredAt = T0 - 2 * 60 * MIN
      engine.setFlushSetupState({ phase: 'active', lastBarTs: T0 - MIN, enteredAt, lastEntryAt: enteredAt,
        entryPrice: 60_000, targetPrice: 60_600, stopPrice: 59_400 })
      const results = run()
      assert.equal(results[60].flushSetup.phase, 'active')
      assert.equal(results.at(-1)?.type, closesInZone ? 'NEUTRAL' : 'BUY')
    }
  })

  it('publishes NEUTRAL close when an open flush setup exits inside the no-trade zone', () => {
    const series = buildSeries()
    const { enteredAt, exit } = replayFlushSetup(series).entries[0]
    let now = D0 + 25 * 60 * MIN - 90 * MIN
    const view = { getCandles: (tf) => liveView(series, now).getCandles(tf) }
    const engine = createSignalEngine(view, { now: () => now })
    // Enter outside the 6h no-trade zone, then cross into the zone before the target exit.
    const expiry = enteredAt + 6 * 60 * MIN + 2 * MIN
    assert.ok(exit.at > enteredAt + 2 * MIN && exit.at < expiry, 'exit occurs inside the 6h no-trade zone')
    let heldLong = null
    const types = new Map()
    for (; now <= exit.at; now += MIN) {
      const result = engine.computeSignals(expiry, heldLong)
      types.set(now, result)
      if (result.type === 'BUY') heldLong = { direction: 'up' }
      else if (result.type === 'NEUTRAL' || result.type === 'SELL' || result.type === 'STRONG_SELL') heldLong = null
    }
    assert.equal(types.get(enteredAt).type, 'BUY')
    assert.equal(types.get(enteredAt).noTradeZone, false)
    const duringNtz = types.get(exit.at - MIN)
    assert.equal(duringNtz.noTradeZone, true)
    assert.equal(duringNtz.type, 'NO_TRADE_ZONE')
    const atExit = types.get(exit.at)
    assert.equal(atExit.noTradeZone, true)
    assert.equal(atExit.type, 'NEUTRAL')
    assert.equal(atExit.source, 'flush-setup')
    assert.equal(atExit.flushSetup.lastExit.reason, 'target')
  })

  it('does not close an unrelated held long when a flush entered inside the no-trade zone exits', () => {
    const series = buildSeries()
    const { enteredAt, exit } = replayFlushSetup(series).entries[0]
    let now = D0 + 25 * 60 * MIN - 90 * MIN
    const view = { getCandles: (tf) => liveView(series, now).getCandles(tf) }
    const engine = createSignalEngine(view, { now: () => now })
    // Both entry and exit occur inside the 6h no-trade zone, so this setup never opened a BUY.
    const expiry = exit.at + 60 * MIN
    assert.ok(enteredAt >= expiry - 6 * 60 * MIN, 'entry occurs inside the 6h no-trade zone')
    const types = new Map()
    for (; now <= exit.at; now += MIN) {
      types.set(now, engine.computeSignals(expiry, { direction: 'up' }))
    }
    assert.equal(types.get(enteredAt).type, 'NO_TRADE_ZONE')
    const atExit = types.get(exit.at)
    assert.equal(atExit.noTradeZone, true)
    assert.equal(atExit.type, 'NO_TRADE_ZONE')
    assert.equal(atExit.source, 'composite')
    assert.equal(atExit.flushSetup.lastExit, null, 'a setup that never opened a long has no exit to report')
  })
})
