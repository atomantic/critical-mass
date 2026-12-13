// @ts-check
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const { SWING_DIP_PARAMS, createSwingDipRule } = require('../src/updown/swing-dip-setup')
const { replayFlushSetup } = require('../src/updown/flush-setup')
const { nextExpiryMs } = require('../src/updown/up-dip-setup')

const MIN = 60_000
const DAY = 86_400_000
// Monday: the flush lands Tuesday, more than 3 days before Saturday's expiry.
const D0 = Date.UTC(2026, 0, 5)

/**
 * 1m series: a flat prior day at 100k, a 20-minute slide to `floor` starting at
 * `flushAt`, a bounce, and optionally a second slide to `floor2` at `secondAt`.
 */
const buildSeries = ({ flushAt = 25 * 60, floor = 98_500, secondAt = null, floor2 = 97_500, total = 28 * 60 } = {}) => {
  const out = []
  let prev = 100_000
  for (let m = 0; m < total; m++) {
    let close
    if (m < flushAt) close = 100_000 + (m % 2 ? 5 : -5)
    else if (m < flushAt + 20) close = 100_000 - ((100_000 - floor) * (m - flushAt + 1)) / 20
    else if (secondAt == null || m < secondAt) close = Math.min(99_000, floor + (m - flushAt - 19) * 60)
    else if (m < secondAt + 20) {
      const from = Math.min(99_000, floor + (secondAt - flushAt - 20) * 60)
      close = from - ((from - floor2) * (m - secondAt + 1)) / 20
    } else close = Math.min(99_000, floor2 + (m - secondAt - 19) * 60)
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
    else { b.high = Math.max(b.high, c.high); b.low = Math.min(b.low, c.low); b.close = c.close }
  }
  return [...buckets.values()]
}

/** Completed candles as the live cache would expose them at `now`. */
const tfAt = (series, now) => {
  const done = series.filter(c => c.timestamp + MIN <= now)
  const completed = (interval) => aggregate(done, interval).filter(c => c.timestamp + interval <= now)
  return { '1m': done.slice(-180), '15m': completed(15 * MIN).slice(-180), '1d': completed(DAY) }
}

/** Run the rule minute by minute from `from` to `to`; returns every entry seen. */
const walk = (rule, series, from, to) => {
  const entries = []
  for (let now = from; now <= to; now += MIN) {
    const f = rule.computeFeatures(tfAt(series, now))
    if (f?.entry) entries.push({ now, ...f.entry })
  }
  return entries
}

const contract = (over = {}) => ({ floor: 97_600, ceiling: 99_600, range: 2000, maxPayout: 1000, expiry: nextExpiryMs(D0 + DAY), expiryDate: '2026-01-10', ...over })

describe('swing dip rule: entries', () => {
  it('reports an entry on the bar the flush confirms, then is idle again', () => {
    const series = buildSeries()
    const { enteredAt, entryPrice } = replayFlushSetup(series).entries[0]
    const rule = createSwingDipRule()
    const entries = walk(rule, series, enteredAt - 90 * MIN, enteredAt + 30 * MIN)
    assert.equal(entries.length, 1)
    assert.equal(entries[0].at, enteredAt)
    assert.equal(entries[0].price, entryPrice)
    const next = rule.computeFeatures(tfAt(series, enteredAt + 31 * MIN))
    assert.equal(next?.entry, null)
    assert.notEqual(next?.phase, 'active')
  })

  it('drops an entry found while replaying buffered history after a restart', () => {
    const series = buildSeries()
    const { enteredAt } = replayFlushSetup(series).entries[0]
    const f = createSwingDipRule().computeFeatures(tfAt(series, enteredAt + 5 * MIN))
    assert.equal(f?.entry, null)
  })

  it('drops a buffered confirmation when an already running tracker catches up', () => {
    const series = buildSeries()
    const { enteredAt } = replayFlushSetup(series).entries[0]
    const rule = createSwingDipRule()

    rule.computeFeatures(tfAt(series, enteredAt - MIN))
    const f = rule.computeFeatures(tfAt(series, enteredAt + 5 * MIN))

    assert.equal(f?.entry, null)
    assert.notEqual(f?.phase, 'active')
  })

  it('spaces entry signals by entryCooldownMin', () => {
    const series = buildSeries({ secondAt: 25 * 60 + 30 })
    const from = D0 + 25 * 60 * MIN - 90 * MIN
    const to = series.at(-1).timestamp + MIN
    const fast = walk(createSwingDipRule({ params: { ...SWING_DIP_PARAMS, entryCooldownMin: 5 } }), series, from, to)
    const slow = walk(createSwingDipRule(), series, from, to)
    assert.equal(fast.length, 2)
    assert.ok(fast[1].at - fast[0].at < 60 * MIN)
    // A still-armed second flush waits out the cooldown rather than entering early.
    assert.equal(slow[0].at, fast[0].at)
    assert.ok(slow.every((e, i) => i === 0 || e.at - slow[i - 1].at > 60 * MIN))
  })
})

describe('swing dip rule: decisions', () => {
  const rule = createSwingDipRule()
  const now = D0 + DAY + 3 * 3_600_000 // Tuesday 03:00 UTC, ~4.2 days to expiry
  const entry = { at: now, price: 98_300, armedMetrics: { dropPct: 1.5, belowDailyPct: 1.5, rsi: 20 } }
  const features = (over = {}) => ({ timestamp: now - MIN, price: 98_300, phase: /** @type {const} */ ('idle'), entry, ...over })
  const base = { now, halfSpread: 35, params: SWING_DIP_PARAMS }

  it('enters on a listed contract when one is picked', () => {
    const listed = contract()
    const d = rule.decide({ ...base, features: features(), position: null, pick: () => listed })
    assert.equal(d.action, 'ENTER')
    assert.equal(d.size, 1)
    assert.equal(d.contract.assumedListing, undefined)
    assert.equal(d.contract, listed)
    assert.equal(d.expected?.targetBtc, listed.ceiling)
  })

  it('enters on an assumed listing when no quote was recorded', () => {
    const d = rule.decide({ ...base, features: features(), position: null, pick: () => null })
    assert.equal(d.action, 'ENTER')
    assert.equal(d.contract.assumedListing, true)
    assert.equal(d.contract.floor, Math.floor((98_300 - SWING_DIP_PARAMS.floorOffset) / 100) * 100)
    assert.equal(d.contract.ceiling, d.contract.floor + 2000)
  })

  it('stands aside late in the week', () => {
    const late = nextExpiryMs(now) - 2.9 * DAY
    const d = rule.decide({ ...base, now: late, features: features(), position: null, pick: () => contract() })
    assert.equal(d.action, 'STAND_ASIDE')
    assert.match(d.reasons[0], /too late in the week/)
  })

  it('stands aside without a flush entry, saying when it is armed', () => {
    const flat = rule.decide({ ...base, features: features({ entry: null }), position: null })
    assert.equal(flat.action, 'STAND_ASIDE')
    assert.equal(flat.reasons[0], 'no flush entry')
    const armed = rule.decide({ ...base, features: features({ entry: null, phase: 'armed' }), position: null })
    assert.equal(armed.reasons[1], 'armed, waiting for bounce')
  })

  it('holds until maxHoldMin, then exits', () => {
    const position = { contract: contract(), contracts: 1, cost: 370, entryPrice: 98_300, lastFillPrice: 98_300, halfSpread: 35 }
    const hold = rule.decide({ ...base, features: features({ entry: null }), position: { ...position, openedAt: now - 4319 * MIN } })
    assert.equal(hold.action, 'HOLD')
    const exit = rule.decide({ ...base, features: features({ entry: null }), position: { ...position, openedAt: now - 4320 * MIN } })
    assert.equal(exit.action, 'EXIT')
    assert.match(exit.reasons[0], /held 72h/)
  })

  it('never adds or re-enters while holding', () => {
    const position = { contract: contract(), contracts: 1, cost: 370, entryPrice: 98_300, lastFillPrice: 98_300, openedAt: now - 60 * MIN, halfSpread: 35 }
    const d = rule.decide({ ...base, features: features(), position, pick: () => contract() })
    assert.equal(d.action, 'HOLD')
  })
})

describe('swing dip rule: tracker state', () => {
  const series = buildSeries()
  const { enteredAt } = replayFlushSetup(series).entries[0]

  it('carries the cooldown to a new rule and starts over on setState(null)', () => {
    const rule = createSwingDipRule()
    walk(rule, series, enteredAt - 90 * MIN, enteredAt)
    const saved = JSON.parse(JSON.stringify(rule.getState()))
    assert.equal(saved.lastEntryAt, enteredAt)

    const restarted = createSwingDipRule()
    restarted.setState(saved)
    assert.equal(restarted.getState().lastEntryAt, enteredAt)
    assert.equal(restarted.getState().lastBarTs, saved.lastBarTs)

    restarted.setState(null)
    assert.equal(restarted.getState().lastEntryAt, null)
    assert.equal(restarted.getState().lastBarTs, 0)
  })

  it('spends no cooldown on a voided window', () => {
    const rule = createSwingDipRule()
    walk(rule, series, enteredAt - 90 * MIN, enteredAt - MIN)
    const features = rule.computeFeatures(tfAt(series, enteredAt), undefined, { voided: true })
    assert.equal(features?.entry, null)
    assert.equal(rule.getState().lastEntryAt, null)
    assert.equal(rule.getState().phase, 'idle')
  })
})
