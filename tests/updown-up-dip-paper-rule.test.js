// @ts-check
const { describe, it, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { createUpDipPaper } = require('../src/updown/up-dip-paper')
const { UP_DIP_RULE } = require('../src/updown/up-dip-paper')
const { UP_DIP_PARAMS } = require('../src/updown/up-dip-setup')
const { SWING_DIP_PARAMS, SWING_BACKTEST_METHOD, createSwingDipRule } = require('../src/updown/swing-dip-setup')

const MIN = 60_000
// Monday 12:00 UTC: 4.9 days before Saturday's 09:00 UTC expiry.
const T0 = Date.parse('2026-11-16T12:00:00Z')
const EXPIRY = Date.parse('2026-11-21T09:00:00Z')
const CONTRACT = { floor: 63_300, ceiling: 65_300, range: 2000, maxPayout: 1000, expiry: EXPIRY, expiryDate: '2026-11-21' }
const near = (/** @type {number} */ a, /** @type {number} */ b) => assert.ok(Math.abs(a - b) < 0.006, `${a} !== ${b}`)

const bar = (/** @type {number} */ i, over = {}) => ({ timestamp: T0 + i * MIN, open: 64_000, high: 64_050, low: 63_950, close: 64_000, volume: 0, ...over })

/** @type {string} */ let dir
/** @type {string} */ let file
/** @type {any[]} */ let candles
/** @type {any} */ let pickResult
/** @type {number|null} */ let entryAt

/** The swing rule's decisions over stub features: an entry on the bar at `entryAt`. */
const stubRule = () => {
  const real = createSwingDipRule()
  return {
    computeFeatures: (/** @type {any} */ tf) => {
      const last = tf['1m'].at(-1)
      const entry = last.timestamp + MIN === entryAt ? { at: entryAt, price: last.close, armedMetrics: null } : null
      return { timestamp: last.timestamp, price: last.close, phase: 'idle', entry }
    },
    decide: real.decide,
  }
}

const make = (rule = /** @type {import('../src/updown/up-dip-paper').UpDipRule} */ (stubRule()), options = /** @type {Partial<Parameters<typeof createUpDipPaper>[0]>} */ ({})) => createUpDipPaper({
  getCandles: (tf) => (tf === '1m' ? candles : []),
  getHalfSpread: () => 35,
  pick: () => pickResult,
  statePath: file, archiveDir: path.join(dir, 'archive'),
  writeJSON: (p, d) => fs.writeFileSync(p, JSON.stringify(d)),
  params: SWING_DIP_PARAMS,
  rule,
  logger: { warn: () => {} },
  ...options,
})

/** Step one book bar by bar over `bars`. */
const run = (/** @type {any[]} */ bars, paper = make()) => {
  for (let i = 1; i <= bars.length; i++) { candles = bars.slice(Math.max(0, i - 180), i); paper.step() }
  return paper.getStatus()
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'up-dip-rule-'))
  file = path.join(dir, 'up-dip-paper-swing.json')
  candles = []
  pickResult = CONTRACT
  entryAt = T0 + 3 * MIN // the rule enters on bar 2's close
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

describe('Up dip paper book with the swing rule', () => {
  it('opens one contract at the next bar open', () => {
    const s = run([bar(0), bar(1), bar(2), bar(3)])
    assert.equal(s.position.contracts, 1)
    assert.equal(s.position.contract.range, 2000)
    assert.equal(s.position.openedAt, T0 + 3 * MIN)
    near(s.position.cost, 0.5 * (64_035 - 63_300) + 1.99)
  })

  it('loses the whole cost on a floor knock-out', () => {
    const s = run([bar(0), bar(1), bar(2), bar(3), bar(4, { low: 63_300 })])
    assert.equal(s.cycles[0].reason, 'knock_out_floor')
    near(s.cycles[0].pnl, -(0.5 * (64_035 - 63_300) + 1.99))
  })

  it('pays the max payout less the fee on a ceiling knock-out', () => {
    const s = run([bar(0), bar(1), bar(2), bar(3), bar(4, { high: 65_300 })])
    assert.equal(s.cycles[0].reason, 'knock_out_ceiling')
    near(s.cycles[0].proceeds, 1000 - 1.99)
  })

  it('sells at the bid after the max hold', () => {
    const hold = SWING_DIP_PARAMS.maxHoldMin
    const bars = Array.from({ length: hold + 6 }, (_, i) => bar(i))
    const s = run(bars)
    assert.equal(s.cycles.length, 1)
    assert.equal(s.cycles[0].reason, 'exit')
    assert.equal(s.cycles[0].closedAt, T0 + (3 + hold) * MIN)
    near(s.cycles[0].proceeds, 0.5 * (63_965 - 63_300) - 1.99)
  })

  it('marks a cycle on an assumed listing when no quote was recorded', () => {
    pickResult = null
    const s = run([bar(0), bar(1), bar(2), bar(3), bar(4, { high: 66_000 })])
    assert.equal(s.cycles[0].contract.assumedListing, true)
    assert.equal(s.cycles[0].contract.floor, Math.floor((64_000 - SWING_DIP_PARAMS.floorOffset) / 100) * 100)
  })

  it('delivers every closed cycle to the offline replay observer', () => {
    const rule = stubRule()
    /** @type {number[]} */ const closedAt = []
    const paper = make({
      ...rule,
      computeFeatures(tf) {
        entryAt = tf['1m'].at(-1).timestamp + MIN
        return rule.computeFeatures(tf)
      },
    }, { onCycleClosed: (cycle) => closedAt.push(cycle.closedAt) })
    const bars = Array.from({ length: 56 }, (_, i) => bar(i, i === 0 ? {} : { high: 65_300 }))
    const status = run(bars, paper)
    assert.equal(status.cycles.length, 50)
    assert.equal(closedAt.length, 55)
    assert.equal(closedAt[0], T0 + 2 * MIN)
    assert.equal(closedAt.at(-1), T0 + 56 * MIN)
  })

  it('hides the figures of legacy Swing backtests that truncated cycles or used held-out prices in training', () => {
    const backtestPath = path.join(dir, 'swing-report.json')
    const paper = make(stubRule(), { backtestPath, backtestMethod: SWING_BACKTEST_METHOD })
    const report = { spread: 35, defaults: { train: { cycles: 50 }, test: { cycles: 15 } } }
    fs.writeFileSync(backtestPath, JSON.stringify(report))
    assert.deepEqual(paper.getStatus().backtest, { stale: 'method' })

    fs.writeFileSync(backtestPath, JSON.stringify({ ...report, method: SWING_BACKTEST_METHOD }))
    assert.equal(paper.getStatus().backtest.train.cycles, 50)
    assert.equal(paper.getStatus().backtest.test.cycles, 15)
  })

  it('a frozen book evaluates the rule but opens nothing', () => {
    fs.writeFileSync(file, JSON.stringify({ lastBarTs: T0 - MIN, startedAt: T0 - MIN, pricing: { spread: false }, totals: { cycles: 1, wins: 1, losses: 0, pnl: 5, worst: 5 }, cycles: [{ pnl: 5 }] }))
    const s = run([bar(0), bar(1), bar(2), bar(3), bar(4)])
    assert.equal(s.needsReset, true)
    assert.equal(s.position, null)
    assert.equal(s.latest.decision.action, 'STAND_ASIDE')
  })
})

describe('Up dip default rule: listing', () => {
  const features = { price: 64_000, dropPct: 1, vs15m: 0, rsi1m: 45, green1m: true, vs1m: 0, vs1h: 0 }
  const decide = (/** @type {() => any} */ pick) => UP_DIP_RULE.decide({ features, position: null, now: T0, halfSpread: 35, params: UP_DIP_PARAMS, pick })

  it('enters on an assumed $100-grid floor when no quote is recorded', () => {
    const d = decide(() => null)
    assert.equal(d.action, 'ENTER')
    assert.equal(d.contract.assumedListing, true)
    assert.equal(d.contract.floor, 62_500)
  })

  it('takes a recorded quote over the assumption', () => {
    const listed = { floor: 62_600, ceiling: 64_600, range: 2000, maxPayout: 1000, expiry: Date.parse('2026-11-21T09:00:00Z'), expiryDate: '2026-11-21' }
    const d = decide(() => listed)
    assert.equal(d.contract, listed)
    assert.ok(!d.reasons.some((r) => r.startsWith('assumed listing')))
  })

  it('totals assumed and listed cycles apart', () => {
    const cycle = (/** @type {number} */ pnl, assumedListing = false) => ({ pnl, contract: { assumedListing } })
    fs.writeFileSync(file, JSON.stringify({ pricing: { spread: true, source: 'cryptocom-index' }, cycles: [cycle(10), cycle(-4, true), cycle(6, true)] }))
    const { summary } = make(stubRule()).getStatus()
    assert.deepEqual(summary.assumed, { cycles: 2, wins: 1, losses: 1, pnl: 2 })
    assert.deepEqual(summary.listed, { cycles: 1, wins: 1, losses: 0, pnl: 10 })
  })
})

describe('Up dip paper book: stateful rule', () => {
  /** A rule whose saved state is the number of the bar that armed it. */
  const statefulRule = () => {
    /** @type {{armedAt: number|null}} */
    let state = { armedAt: null }
    /** @type {boolean[]} */
    const voided = []
    return {
      ...stubRule(),
      voided,
      computeFeatures(/** @type {any} */ tf, /** @type {any=} */ _params, /** @type {{voided: boolean}=} */ options) {
        voided.push(!!options?.voided)
        const last = tf['1m'].at(-1)
        if (last.timestamp === T0 + 2 * MIN) state = { armedAt: last.timestamp }
        return { timestamp: last.timestamp, price: last.close, phase: 'idle', entry: null }
      },
      getState: () => ({ ...state }),
      setState: (/** @type {any} */ saved) => { state = saved ?? { armedAt: null } },
    }
  }

  it('saves rule state as it changes, restores it on restart and reload, and clears it on reset', () => {
    const rule = statefulRule()
    run([bar(0), bar(1), bar(2)], make(rule))
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).rule.armedAt, T0 + 2 * MIN, 'saved before the next checkpoint')

    const restarted = statefulRule()
    const paper = make(restarted)
    assert.equal(restarted.getState().armedAt, T0 + 2 * MIN)

    restarted.setState(null)
    paper.reload()
    assert.equal(restarted.getState().armedAt, T0 + 2 * MIN)

    paper.reset({ now: T0 })
    assert.equal(restarted.getState().armedAt, null)
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).rule.armedAt, null)
  })

  it('tells the rule when a hole voids the window', () => {
    const rule = statefulRule()
    candles = [bar(0), bar(1)]
    const paper = make(rule)
    paper.step()
    candles = [bar(0), bar(1), bar(20)]
    paper.step()
    assert.deepEqual(rule.voided, [false, true])
  })
})
